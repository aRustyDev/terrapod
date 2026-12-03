"""Private, conservative snapshots for derived static configure runs.

Ansible resolves variables and groups; this module hashes its output and never
implements inventory precedence. All ambiguous snapshots disable narrowing.
"""

import hashlib
import json
import os
import re
import stat
from pathlib import Path

HEX = re.compile(r"[0-9a-f]{64}\Z")
HOST = re.compile(r"[A-Za-z0-9_.-]{1,255}\Z")


def _hash_json(value):
    raw = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False
    ).encode("ascii")
    return hashlib.sha256(raw).hexdigest()


def config_digest(root):
    """Hash sorted relative paths, kinds, modes and bytes before Ansible runs.

    Refuse symlinks rather than follow possibly external/cyclic subtrees; callers
    treat refusal as a wide run and omit the snapshot.
    """
    root = Path(root)
    entries = []
    for base, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            p = Path(base) / name
            st = p.lstat()
            if stat.S_ISLNK(st.st_mode) or not (
                stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)
            ):
                raise ValueError("unsupported configuration entry")
            entries.append((p.relative_to(root).as_posix(), p, st))
    digest = hashlib.sha256(b"terrapod-config-v1\0")
    for rel, p, st in sorted(entries, key=lambda entry: entry[0]):
        path = rel.encode("utf-8", "surrogateescape")
        digest.update(len(path).to_bytes(8, "big"))
        digest.update(path)
        digest.update(b"d" if stat.S_ISDIR(st.st_mode) else b"f")
        digest.update((st.st_mode & 0o777).to_bytes(2, "big"))
        if stat.S_ISREG(st.st_mode):
            digest.update(st.st_size.to_bytes(8, "big"))
            with p.open("rb") as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b""):
                    digest.update(chunk)
    return digest.hexdigest()


def snapshot(config_hash, resolved, eligible):
    if not HEX.fullmatch(config_hash) or not isinstance(resolved, dict):
        raise ValueError("invalid inventory")
    meta = resolved.get("_meta", {})
    if not isinstance(meta, dict) or not isinstance(meta.get("hostvars", {}), dict):
        raise ValueError("invalid host variables")
    hostvars = meta.get("hostvars", {})
    groups, membership = {}, {}
    for name, group in resolved.items():
        if name == "_meta":
            continue
        if not isinstance(name, str) or not isinstance(group, dict):
            raise ValueError("invalid inventory group")
        children = group.get("children", [])
        hosts = group.get("hosts", [])
        if not isinstance(children, list) or not all(
            isinstance(x, str) for x in children
        ):
            raise ValueError("invalid group children")
        if not isinstance(hosts, list) or not all(isinstance(x, str) for x in hosts):
            raise ValueError("invalid group hosts")
        groups[name] = sorted(set(children))
        for host in hosts:
            membership.setdefault(host, set()).add(name)
    selected = sorted(set(eligible))
    if len(selected) > 8192 or any(
        not isinstance(n, str) or not HOST.fullmatch(n) for n in selected
    ):
        raise ValueError("invalid hosts")
    if any(n not in membership for n in selected):
        raise ValueError("selected host absent from full inventory")
    result = {}
    for name in selected:
        value = hostvars.get(name, {})
        if not isinstance(value, dict):
            raise ValueError("invalid host variables")
        result[name] = _hash_json({"vars": value, "groups": sorted(membership[name])})
    return {
        "configDigest": config_hash,
        "groupsDigest": _hash_json(groups),
        "hosts": result,
    }


def valid_baseline(baseline):
    if not isinstance(baseline, dict) or set(baseline) != {
        "configDigest",
        "groupsDigest",
        "hosts",
    }:
        return False
    config = baseline["configDigest"]
    groups = baseline["groupsDigest"]
    hosts = baseline["hosts"]
    return (
        isinstance(config, str)
        and HEX.fullmatch(config) is not None
        and isinstance(groups, str)
        and HEX.fullmatch(groups) is not None
        and isinstance(hosts, dict)
        and len(hosts) <= 8192
        and all(
            isinstance(k, str)
            and HOST.fullmatch(k)
            and isinstance(v, str)
            and HEX.fullmatch(v)
            for k, v in hosts.items()
        )
    )


def narrowed_hosts(
    current, baseline, eligible, *, configure_all=False, partial=False, retry=False
):
    """Return changed eligible hosts, or None when a wide run is required."""
    if (
        configure_all
        or partial
        or retry
        or not valid_baseline(baseline)
        or not valid_baseline(current)
    ):
        return None
    if (
        baseline["configDigest"] != current["configDigest"]
        or baseline["groupsDigest"] != current["groupsDigest"]
    ):
        return None
    allowed = set(eligible)
    changed = {
        name
        for name, digest in current["hosts"].items()
        if baseline["hosts"].get(name) != digest
    } & allowed
    return sorted(changed) if changed else None


def receipt_safe(selected, recap, saw_unreachable):
    """Never advance a baseline for hosts without a clean final recap."""
    if not selected or not isinstance(recap, dict):
        return False
    for name in selected:
        stats = recap.get(name)
        if not isinstance(stats, dict) or name in saw_unreachable:
            return False
        if any(stats.get(key, 0) for key in ("failures", "unreachable", "ignored")):
            return False
    return True
