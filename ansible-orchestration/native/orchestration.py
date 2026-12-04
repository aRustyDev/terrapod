"""Run the pinned native executor using the orchestration controller API."""
import http.client
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import uuid
from datetime import datetime

import runner

PREFIX = "/internal/ansible/v1"


def send(method, path, values=None, body=None, token=None):
    if values is not None:
        body = json.dumps({"data": {"attributes": values}}).encode()
    media = "application/json" if values is not None else "application/octet-stream"
    return runner_request(method, PREFIX + path, runner.POOL if token is None else token, body, content_type=media)


runner_request = runner.request


class Transport:
    def __init__(self, attempt, sequence, expires_at, deadline):
        self.path = "/attempts/" + attempt
        self.sequence = sequence
        self.finished = False
        self.targets = []
        self.pending = None
        self.lock = threading.Lock()
        self.expiry = time.monotonic() + max(0, expires_at - time.time())
        self.deadline = deadline

    def retry(self, operation, *, stopping=False):
        # Retry the same operation after an ambiguous response. The controller
        # deduplicates events by sequence and content, including after restart.
        while True:
            try:
                status, body = operation()
                if 500 <= status <= 599:
                    raise OSError("controller unavailable")
                if not 200 <= status < 300:
                    raise urllib.error.HTTPError("", status, "controller rejected request", {}, None)
                return status, body
            except urllib.error.HTTPError as exc:
                if exc.code < 500:
                    raise
            except (OSError, TimeoutError, http.client.IncompleteRead):
                pass
            remaining = (self.deadline - time.time()) if stopping else (self.expiry - time.monotonic())
            if remaining <= 0:
                raise runner.LostLease()
            time.sleep(min(1, remaining))

    def event(self, kind, **fields):
        with self.lock:
            if self.finished:
                return 204, b""
            # An interrupted heartbeat may have committed despite a lost reply.
            # Resolve it before allocating the sequence for the stop event.
            if self.pending is not None and kind == "stopped":
                pending = self.pending
                try:
                    self.retry(lambda: send("POST", self.path + "/events", pending), stopping=True)
                except urllib.error.HTTPError as exc:
                    if exc.code != 409:
                        raise
                else:
                    self.sequence = pending["sequence"]
                    if pending["kind"] in ("result", "stopped"):
                        self.finished = True
                self.pending = None
                if self.finished:
                    return 204, b""
            if self.pending is not None:
                raise runner.LostLease()
            payload = {"kind": kind, "sequence": self.sequence + 1, **fields}
            self.pending = payload
            try:
                status, body = self.retry(lambda: send("POST", self.path + "/events", payload),
                                          stopping=kind == "stopped")
            except urllib.error.HTTPError:
                self.pending = None  # A definitive rejection did not commit.
                raise
            self.pending = None
            self.sequence += 1
            if kind == "heartbeat":
                self.expiry = time.monotonic() + 55
            self.finished = kind in ("result", "stopped")
            return status, body

    def request(self, _method, path, _token, data=None, _fence=None, _content_type=None):
        suffix = path.split(self.path, 1)[1]
        if suffix == "/archive":
            return self.retry(lambda: send("GET", self.path + suffix))
        if suffix == "/heartbeat":
            return self.event("heartbeat")
        if suffix == "/stopped":
            return self.event("stopped")
        if suffix.startswith("/artifacts/"):
            return self.retry(lambda: send("PUT", self.path + suffix, body=data))
        if suffix == "/targets":
            self.targets = [target["name"] for target in json.loads(data)]
            return 204, b""
        if suffix == "/complete":
            result = json.loads(data)
            reports = {entry["name"]: entry for entry in result["hosts"]}
            hosts = [{"host": name, "status": host_status(reports.get(name))}
                     for name in self.targets]
            return self.event("result", status="succeeded" if result["outcome"] == "success" else "failed",
                              result={"targets": self.targets, "hosts": hosts})
        raise ValueError("Unsupported native runner operation")


def host_status(report):
    if report is None:
        return "unreached"
    for name, field in [("unreachable", "unreachable"), ("failed", "failures"),
                        ("changed", "changed"), ("ok", "ok")]:
        if report.get(field):
            return name
    return "skipped"


def vault_credentials(attempt, token, transport=None):
    if not isinstance(token, str) or not token:
        raise ValueError("Missing scoped credential token")
    fetch = lambda: send("GET", "/attempts/" + attempt + "/credentials", token=token)
    status, body = transport.retry(fetch) if transport else fetch()
    if status != 200:
        raise ValueError("Credential delivery failed")
    data = json.loads(body)
    if not isinstance(data, dict) or set(data) != {"ansible_vault_auth"}:
        raise ValueError("Unsupported credential type")
    vault = data["ansible_vault_auth"]
    if not isinstance(vault, dict) or not vault:
        raise ValueError("Invalid vault credentials")
    for identity, entry in vault.items():
        if (not isinstance(identity, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", identity)
                or not isinstance(entry, dict) or set(entry) != {"password"}
                or not isinstance(entry["password"], str) or not entry["password"]
                or any(c in entry["password"] for c in "\r\n\0")):
            raise ValueError("Invalid vault credential")
    return vault


def execute_with_vault(config, credential_loader, answers):
    original = runner.Attempt
    with tempfile.TemporaryDirectory(prefix="tp-vault-") as control:
        class VaultAttempt(original):
            def __init__(self, c, uid, gid):
                super().__init__(c, uid, gid)
                self.vault_args = None

            def run(self, args, cwd, env, output=None):
                # execute() has started its heartbeat and watchdog before run().
                # Setup failures are handled by the pinned executor's failure path.
                if self.vault_args is None:
                    try:
                        vault = credential_loader()
                    except urllib.error.HTTPError as exc:
                        if exc.code == 409:
                            self.stop()
                            raise runner.LostLease() from exc
                        raise
                    if self.lost.is_set():
                        raise runner.LostLease()
                    os.chown(control, 0, self.gid)
                    os.chmod(control, 0o750)
                    vault_args = []
                    answers_path = os.path.join(control, "answers.json")
                    runner.exclusive_write(answers_path, json.dumps({"terrapod_survey": answers}).encode(), 0, self.gid, 0o440)
                    vault_args.extend(["--extra-vars", "@" + answers_path])
                    for index, (identity, entry) in enumerate(vault.items()):
                        path = os.path.join(control, str(index))
                        runner.exclusive_write(path, entry["password"].encode(), 0, self.gid, 0o440)
                        vault_args.extend(["--vault-id", identity + "@" + path])
                    self.vault_args = vault_args
                if args and args[0] == "ansible-playbook":
                    args = args[:1] + self.vault_args + args[1:]
                return super().run(args, cwd, env, output)

        runner.Attempt = VaultAttempt
        try:
            runner.execute(config)
        finally:
            runner.Attempt = original


def main():
    if not runner.BASE.startswith("https://"):
        raise ValueError("HTTPS controller required")
    key = str(uuid.uuid4())
    claim = {"claim-id": key, "launch-id": os.environ["TP_LAUNCH_ID"]}
    claim_transport = Transport("", 0, time.time() + 55, time.time() + 55)
    status, body = claim_transport.retry(lambda: send("POST", "/claims", claim))
    if status == 204:
        return
    attempt = json.loads(body)["data"]
    attrs = attempt["attributes"]
    spec = attrs["job"]
    if spec["image"].rsplit("@", 1)[-1] != runner.IMAGE:
        raise ValueError("Runner assignment image mismatch")
    expires = datetime.fromisoformat(attrs["expires-at"]).timestamp()
    deadline = time.time() + 240
    transport = Transport(attempt["id"], attrs["sequence"], expires, deadline)
    def credential_loader():
        return vault_credentials(attempt["id"], attrs.get("credential-token"), transport) if spec["credentials"] else {}
    runner.request = transport.request
    try:
        execute_with_vault({
            "version": 1, "attemptId": attempt["id"], "leaseToken": "", "fence": 0,
            "leaseExpiresAt": expires,
            "deadlineAt": deadline,
            "spec": {"imageDigest": runner.IMAGE, "archiveSha256": spec["source"],
                     "playbook": spec["playbook"], "inventoryPaths": ["inventory.yml"],
                     "configureAllHosts": True},
        }, credential_loader, spec.get("answers", {}))
    except (runner.LostLease, urllib.error.HTTPError):
        if not transport.finished:
            raise


if __name__ == "__main__":
    main()
