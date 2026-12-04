"""Run the pinned native executor using the orchestration controller API."""
import json
import os
import threading
import time
import urllib.error
import uuid
from datetime import datetime

import runner

PREFIX = "/internal/ansible/v1"


def send(method, path, values=None, body=None):
    if values is not None:
        body = json.dumps({"data": {"attributes": values}}).encode()
    media = "application/json" if values is not None else "application/octet-stream"
    return runner_request(method, PREFIX + path, runner.POOL, body, content_type=media)


runner_request = runner.request


class Transport:
    def __init__(self, attempt, sequence):
        self.path = "/attempts/" + attempt
        self.sequence = sequence
        self.finished = False
        self.targets = []
        self.lock = threading.Lock()

    def event(self, kind, **fields):
        with self.lock:
            if self.finished and kind == "heartbeat":
                return 204, b""
            status, body = send("POST", self.path + "/events",
                                {"kind": kind, "sequence": self.sequence + 1, **fields})
            self.sequence += 1
            self.finished = kind in ("result", "stopped")
            return status, body

    def request(self, _method, path, _token, data=None, _fence=None, _content_type=None):
        suffix = path.split(self.path, 1)[1]
        if suffix == "/archive":
            return send("GET", self.path + suffix)
        if suffix == "/heartbeat":
            return self.event("heartbeat")
        if suffix == "/stopped":
            return self.event("stopped")
        if suffix.startswith("/artifacts/"):
            return send("PUT", self.path + suffix, body=data)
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


def main():
    if not runner.BASE.startswith("https://"):
        raise ValueError("HTTPS controller required")
    key = str(uuid.uuid4())
    status, body = send("POST", "/claims",
                        {"claim-id": key, "launch-id": os.environ["TP_LAUNCH_ID"]})
    if status == 204:
        return
    attempt = json.loads(body)["data"]
    attrs = attempt["attributes"]
    spec = attrs["job"]
    if spec["image"].rsplit("@", 1)[-1] != runner.IMAGE or spec["credentials"]:
        raise ValueError("Runner assignment image or credentials mismatch")
    transport = Transport(attempt["id"], attrs["sequence"])
    runner.request = transport.request
    try:
        runner.execute({
            "version": 1, "attemptId": attempt["id"], "leaseToken": "", "fence": 0,
            "leaseExpiresAt": datetime.fromisoformat(attrs["expires-at"]).timestamp(),
            "deadlineAt": time.time() + 240,
            "spec": {"imageDigest": runner.IMAGE, "archiveSha256": spec["source"],
                     "playbook": spec["playbook"], "inventoryPaths": ["inventory.yml"],
                     "configureAllHosts": True},
        })
    except (runner.LostLease, urllib.error.HTTPError):
        if not transport.finished:
            raise


if __name__ == "__main__":
    main()
