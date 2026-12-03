"""Runner inventory source selection and retry identity primitives.

Source ordering follows beta.7 inventory_resolve.py. Configuration files and
inventory are untrusted; callers must execute Ansible in an isolated account.
"""

import configparser
import hashlib
import json
from pathlib import Path


def enabled_plugins(spec):
    plugins = []
    if spec.get("inventoryScripts"):
        plugins.append("script")
    if spec.get("dynamicInventory"):
        plugins.append("auto")
    return ",".join(plugins + ["yaml", "ini"])


def contained(root, entry):
    root = Path(root).resolve()
    p = Path(entry)
    if p.is_absolute() or ".." in p.parts:
        raise ValueError("inventory path escapes configuration directory")
    result = (root / p).resolve()
    if not result.is_relative_to(root) or not result.exists():
        raise ValueError("inventory path missing or outside configuration directory")
    return result


def inventory_sources(root, explicit):
    root = Path(root).resolve()
    entries = list(explicit or [])
    if not entries:
        parser = configparser.ConfigParser(interpolation=None)
        try:
            parser.read(root / "ansible.cfg")
            raw = parser.get("defaults", "inventory", fallback="") or parser.get(
                "inventory", "inventory", fallback=""
            )
            entries = [x.strip() for x in raw.split(",") if x.strip()]
        except configparser.Error as e:
            raise ValueError("invalid ansible.cfg") from e
    return [contained(root, x) for x in entries] if entries else [root]


def identity(name, hostvars):
    """Bind retries to the resolved connection identity, excluding secrets.

    Canonical JSON encoding is part of this runner's v1 protocol.
    """
    props = {
        "name": name,
        "host": hostvars.get("ansible_host", name),
        "port": str(hostvars.get("ansible_port", 22)),
        "user": hostvars.get("ansible_user", ""),
        "transport": hostvars.get("ansible_connection", "ssh"),
    }
    value = json.dumps(
        props,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def validate_retry(selected, retry):
    """Reject missing, duplicate, changed, or newly out-of-scope retry hosts."""
    seen = set()
    for target in retry:
        name = target["name"]
        if (
            name in seen
            or name not in selected
            or identity(name, selected[name]) != target["identity"]
        ):
            raise ValueError("retry target changed, duplicated, or outside scope")
        seen.add(name)
    return seen


def restrict_retry_inventory(inventory, selected, names):
    """Keep only pinned hosts even if a group shares a selected host's name."""
    allowed = set(names)
    for group, value in inventory.items():
        if group != "_meta" and isinstance(value, dict) and "hosts" in value:
            value["hosts"] = [host for host in value["hosts"] if host in allowed]
    inventory.setdefault("_meta", {})["hostvars"] = {
        name: selected[name] for name in names
    }
