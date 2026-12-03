#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import pwd
import re
import signal
import stat
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit
from extract import extract
from narrowing import config_digest, snapshot, narrowed_hosts, receipt_safe
from inventory import (
    contained,
    inventory_sources,
    identity as conn_identity,
    restrict_retry_inventory,
    validate_retry,
)

BASE = os.environ.get("TERRAPOD_URL", "").rstrip("/")
POOL = os.environ.get("TERRAPOD_POOL_TOKEN", "")
IMAGE = os.environ.get("TERRAPOD_IMAGE_DIGEST", "")
HERE = Path(__file__).resolve().parent


class LostLease(Exception):
    pass


class RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


CONTROL_HTTP = urllib.request.build_opener(RejectRedirects)


def request(
    method, path, token, data=None, fence=None, content_type="application/json"
):
    headers = {"Authorization": "Bearer " + token, "User-Agent": "TerraPod-Configure/1"}
    if fence is not None:
        headers["X-TerraPod-Fence"] = str(fence)
    if data is not None:
        headers["Content-Type"] = content_type
    with CONTROL_HTTP.open(
        urllib.request.Request(BASE + path, data=data, headers=headers, method=method),
        timeout=10,
    ) as r:
        return r.status, r.read()


def combine_limits(hard, run):
    hard, run = (hard or "").strip(), (run or "").strip().replace(",", ":")
    if not hard:
        return run
    if not run:
        return hard
    terms = re.split("[:,]", hard)
    if sum(1 for t in terms if t and t[0] not in "&!") > 1:
        raise ValueError("hard limit has multiple union terms")
    return ":".join(
        [run] + [t if t.startswith(("&", "!")) else "&" + t for t in terms if t]
    )


class Attempt:
    def __init__(self, c, uid, gid):
        self.c, self.uid, self.gid = c, uid, gid
        self.path = "/api/v1/configure-runner/attempts/" + c["attemptId"]
        self.lost = threading.Event()
        self.done = threading.Event()
        self.proc = None
        self.lock = threading.Lock()
        self.expiry = time.monotonic() + max(
            0, min(55, c["leaseExpiresAt"] - time.time(), c["deadlineAt"] - time.time())
        )

    def call(self, method, suffix, data=None, ctype="application/json"):
        if self.lost.is_set():
            raise LostLease()
        return request(
            method,
            self.path + suffix,
            self.c["leaseToken"],
            data,
            self.c["fence"],
            ctype,
        )

    def stop(self):
        self.lost.set()
        with self.lock:
            if self.proc and self.proc.poll() is None:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def watchdog(self):
        while not self.done.wait(0.2):
            if time.monotonic() >= self.expiry or time.time() >= self.c["deadlineAt"]:
                self.stop()
                return

    def heartbeat(self):
        while not self.done.is_set():
            try:
                if time.time() >= self.c["deadlineAt"]:
                    raise LostLease()
                started = time.monotonic()
                self.call("POST", "/heartbeat", b"{}")
                self.expiry = started + min(
                    55, max(0, self.c["deadlineAt"] - time.time())
                )
            except Exception:
                self.stop()
                return
            self.done.wait(min(5, max(0.2, self.c["deadlineAt"] - time.time())))

    def run(self, args, cwd, env, output=None):
        with self.lock:
            if self.lost.is_set():
                raise LostLease()
            self.proc = subprocess.Popen(
                args,
                cwd=cwd,
                env=env,
                stdout=subprocess.PIPE if output is None else output,
                stderr=subprocess.PIPE if output is None else subprocess.STDOUT,
                start_new_session=True,
                user=self.uid,
                group=self.gid,
                extra_groups=(),
                umask=0o077,
            )
            proc = self.proc
        out, err = proc.communicate()
        with self.lock:
            self.proc = None
        if self.lost.is_set():
            raise LostLease()
        return proc.returncode, out, err


def exclusive_write(path, data, uid, gid, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as out:
        os.fchown(out.fileno(), uid, gid)
        out.write(data)


def safe_read(path, limit=32 * 1024 * 1024):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return b""
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
            raise ValueError("unsafe or oversized artifact")
        data = f.read(limit + 1)
        if len(data) > limit:
            raise ValueError("oversized artifact")
        return data


def own_tree(path, uid, gid):
    for base, dirs, files in os.walk(path):
        os.chown(base, uid, gid)
        for name in dirs + files:
            p = os.path.join(base, name)
            if not os.path.islink(p):
                os.chown(p, uid, gid)


def execute(c):
    spec = c["spec"]
    if (
        c.get("version") != 1
        or spec.get("imageDigest") != IMAGE
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", IMAGE)
    ):
        raise ValueError("version or image digest mismatch")
    if spec.get("credentialVersions"):
        raise ValueError("credential delivery unsupported")
    if os.geteuid() != 0:
        raise ValueError("supervisor must be root")
    user = pwd.getpwnam("ansible")
    with (
        tempfile.TemporaryDirectory(prefix="tp-configure-") as tmp,
        tempfile.TemporaryDirectory(prefix="tp-control-") as control,
    ):
        os.chown(control, 0, user.pw_gid)
        os.chmod(control, 0o750)
        a = Attempt(c, user.pw_uid, user.pw_gid)
        thread = threading.Thread(target=a.heartbeat, daemon=True)
        thread.start()
        watcher = threading.Thread(target=a.watchdog, daemon=True)
        watcher.start()
        targets_sent = False
        artifacts_sent = set()
        try:
            _, archive = a.call("GET", "/archive")
            if hashlib.sha256(archive).hexdigest() != spec[
                "archiveSha256"
            ].removeprefix("sha256:"):
                raise ValueError("archive hash mismatch")
            archive_file = Path(tmp) / "archive.tar.gz"
            archive_file.write_bytes(archive)
            root = Path(tmp) / "work"
            extract(archive_file, root)
            config = contained(root, spec.get("configDirectory") or ".")
            playbook = contained(config, spec["playbook"])
            sources = inventory_sources(config, spec.get("inventoryPaths"))
            static = not any(
                spec.get(k, False)
                for k in (
                    "dynamicInventory",
                    "inventoryScripts",
                    "partialInventory",
                    "inventoryPartial",
                )
            )
            config_hash = None
            if static and spec.get("retryTargets") is None:
                try:
                    # Roles or task imports can refer to siblings of config.
                    config_hash = config_digest(root)
                except (OSError, ValueError):
                    pass  # Unprovable configuration: execute wide, omit receipt.

            if not spec.get("inventoryScripts", False):
                for source in sources:
                    files = [source] if source.is_file() else source.rglob("*")
                    if any(p.is_file() and os.access(p, os.X_OK) for p in files):
                        raise ValueError("inventory scripts disabled")
            declared = Path(tmp) / "declared.json"
            declared.write_text(json.dumps(spec.get("declaredInventory") or {}))
            fixture_key = os.environ.get("TERRAPOD_FIXTURE_SSH_KEY")
            fixture_known = os.environ.get("TERRAPOD_FIXTURE_KNOWN_HOSTS")
            if bool(fixture_key) != bool(fixture_known):
                raise ValueError(
                    "fixture key and known hosts must be supplied together"
                )
            own_tree(tmp, user.pw_uid, user.pw_gid)
            env = {
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "HOME": tmp,
                "LANG": "C.UTF-8",
                "ANSIBLE_LOCAL_TEMP": tmp + "/local-tmp",
                "ANSIBLE_HOST_KEY_CHECKING": "True",
                "ANSIBLE_CALLBACK_PLUGINS": str(HERE / "callbacks"),
                "TP_HOST_EVENTS_PATH": tmp + "/events.jsonl",
            }
            env["ANSIBLE_INVENTORY_ENABLED"] = ",".join(
                (["script"] if spec.get("inventoryScripts", False) else [])
                + (["auto"] if spec.get("dynamicInventory", False) else [])
                + ["yaml", "ini"]
            )
            if fixture_key:
                env["ANSIBLE_SSH_COMMON_ARGS"] = (
                    "-o UserKnownHostsFile="
                    + tmp
                    + "/known-hosts -o StrictHostKeyChecking=yes"
                )
            args = ["ansible-inventory"]
            for source in [*sources] + (
                [declared] if spec.get("declaredInventory") else []
            ):
                args += ["-i", str(source)]
            limit = combine_limits(spec.get("hardLimit"), spec.get("limit"))
            args += ["--list"]
            full = None
            inventory_warnings = False
            if config_hash is not None:
                rc, full_out, err = a.run(args, config, env)
                if rc:
                    raise ValueError("full inventory resolution failed")
                full = json.loads(full_out)
                inventory_warnings = bool(err)
                if not limit:
                    out = full_out
                else:
                    rc, out, err = a.run(args + ["--limit", limit], config, env)
                    inventory_warnings = inventory_warnings or bool(err)
            else:
                rc, out, err = a.run(
                    args + (["--limit", limit] if limit else []), config, env
                )
            if rc:
                raise ValueError(
                    "inventory resolution failed: "
                    + err.decode(errors="replace")[-1000:]
                )
            resolved = json.loads(out)
            hostvars = resolved.get("_meta", {}).get("hostvars", {})
            names = sorted(
                {
                    n
                    for k, g in resolved.items()
                    if k != "_meta" and isinstance(g, dict)
                    for n in g.get("hosts", [])
                }
            )
            hostvars = {n: hostvars.get(n, {}) for n in names}
            retry = spec.get("retryTargets")
            inventory_snapshot = None
            if full is not None and not inventory_warnings:
                try:
                    inventory_snapshot = snapshot(config_hash, full, names)
                except (TypeError, ValueError, OverflowError):
                    pass  # Non-canonical input must never narrow.
            narrowed = narrowed_hosts(
                inventory_snapshot,
                spec.get("derivedBaseline"),
                names,
                configure_all=bool(spec.get("configureAllHosts")),
                partial=not static,
                retry=retry is not None,
            )
            if narrowed is not None:
                names = narrowed
            if retry is not None:
                names = sorted(validate_retry(hostvars, retry))
            targets = [
                {"name": n, "identity": conn_identity(n, hostvars[n])} for n in names
            ]
            a.call("PUT", "/targets", json.dumps(targets).encode())
            targets_sent = True
            if not names:
                raise ValueError("no selected targets")
            if retry is not None or narrowed is not None:
                restrict_retry_inventory(resolved, hostvars, names)
            frozen = Path(control) / "frozen.json"
            exclusive_write(
                frozen, json.dumps(resolved).encode(), 0, user.pw_gid, 0o440
            )
            script = Path(control) / "inventory.py"
            exclusive_write(
                script,
                b'#!/usr/local/bin/python3\nimport pathlib\nprint(pathlib.Path(__file__).with_name("frozen.json").read_text())\n',
                0,
                user.pw_gid,
                0o550,
            )
            if any(not re.fullmatch(r"[A-Za-z0-9_.-]+", n) for n in names):
                raise ValueError("unsupported host name: " + repr(names))
            selected = Path(control) / "selected"
            exclusive_write(
                selected, ("\n".join(names) + "\n").encode(), 0, user.pw_gid, 0o440
            )
            if fixture_key:
                for source, name in [
                    (fixture_key, "ssh-key"),
                    (fixture_known, "known-hosts"),
                ]:
                    exclusive_write(
                        Path(tmp) / name,
                        Path(source).read_bytes(),
                        user.pw_uid,
                        user.pw_gid,
                    )
            env["ANSIBLE_INVENTORY_ENABLED"] = "script"
            cmd = [
                "ansible-playbook",
                "-i",
                str(script),
                "--limit",
                "@" + str(selected),
            ]
            if fixture_key:
                cmd += ["--private-key", tmp + "/ssh-key"]
            cmd.append(str(playbook))
            log_fd = os.open(
                Path(tmp) / "log",
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
            )
            with os.fdopen(log_fd, "wb") as log:
                rc, _, _ = a.run(cmd, config, env, log)
            events_path = Path(tmp) / "events.jsonl"
            events = safe_read(events_path)
            payloads = Path(tmp) / "events-large.jsonl"
            for kind, data in [
                ("log", safe_read(Path(tmp) / "log")),
                ("events", events),
                ("payloads", safe_read(payloads)),
            ]:
                a.call("PUT", "/artifacts/" + kind, data, "application/octet-stream")
                artifacts_sent.add(kind)
            recap = {}
            unreachable = set()
            for line in events.splitlines():
                event = json.loads(line)
                if event.get("kind") == "stats":
                    recap = event.get("recap", {})
                if event.get("kind") == "unreachable":
                    unreachable.add(event.get("host"))
            if not recap and rc == 0:
                rc = 1
            hosts = [
                {
                    "name": n,
                    **{
                        k: int(s.get(k, 0))
                        for k in (
                            "ok",
                            "changed",
                            "failures",
                            "unreachable",
                            "ignored",
                            "rescued",
                            "skipped",
                        )
                    },
                    "sawUnreachable": n in unreachable,
                }
                for n, s in recap.items()
            ]
            completion = {
                "outcome": "success" if rc == 0 else "failure",
                "exitCode": rc,
                "hosts": hosts,
            }
            if (
                rc == 0
                and inventory_snapshot is not None
                and receipt_safe(names, recap, unreachable)
            ):
                completion["inventorySnapshot"] = inventory_snapshot
            encoded = json.dumps(completion).encode()
            if len(encoded) > 1024 * 1024 and "inventorySnapshot" in completion:
                del completion["inventorySnapshot"]
                encoded = json.dumps(completion).encode()
            a.call("PUT", "/complete", encoded)
        except Exception:
            if not a.lost.is_set():
                try:
                    if not targets_sent:
                        a.call("PUT", "/targets", b"[]")
                    for kind in ("log", "events", "payloads"):
                        if kind not in artifacts_sent:
                            a.call(
                                "PUT",
                                "/artifacts/" + kind,
                                b"",
                                "application/octet-stream",
                            )
                    a.call(
                        "PUT",
                        "/complete",
                        json.dumps(
                            {"outcome": "failure", "exitCode": 1, "hosts": []}
                        ).encode(),
                    )
                except Exception:
                    a.stop()
            if a.lost.is_set():
                # Acknowledgement follows process termination; retry conflicts and
                # transient network failures while this attempt can still be live.
                while True:
                    try:
                        request("POST", a.path + "/stopped", POOL, b"{}")
                        break
                    except Exception:
                        if time.time() >= c["deadlineAt"]:
                            break
                        time.sleep(min(1, max(0, c["deadlineAt"] - time.time())))
            raise
        finally:
            a.done.set()
            thread.join(timeout=12)
            watcher.join(timeout=2)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if not BASE or not POOL:
        raise ValueError("TERRAPOD_URL and TERRAPOD_POOL_TOKEN required")
    url = urlsplit(BASE)
    fixture_http = (
        os.environ.get("TERRAPOD_ALLOW_FIXTURE_HTTP") == "1" and url.scheme == "http"
    )
    if (
        not url.hostname
        or url.username
        or url.password
        or url.query
        or url.fragment
        or (url.scheme != "https" and not fixture_http)
    ):
        raise ValueError("Set an HTTPS controller URL")
    while True:
        status, body = request("POST", "/api/v1/configure-runner/claim", POOL, b"{}")
        if status != 204:
            execute(json.loads(body))
        if args.once:
            return
        if status == 204:
            time.sleep(3)


if __name__ == "__main__":
    main()
