import hashlib, io, json, os, tarfile, time, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import runner


class FakeAttempt:
    claim = None
    document = None
    calls = []
    selected = None
    invocations = []

    def __init__(self, c, uid, gid):
        self.c = c
        self.path = "/attempt"
        self.lost = SimpleNamespace(is_set=lambda: False)
        self.done = SimpleNamespace(set=lambda: None)

    def heartbeat(self):
        pass

    def watchdog(self):
        pass

    def call(self, method, suffix, data=None, ctype=None):
        self.calls.append((method, suffix, data))
        if suffix == "/archive":
            return 200, self.archive
        return 204, b""

    def run(self, args, cwd, env, output=None):
        if args[0] == "ansible-inventory":
            self.invocations.append(args)
            return 0, json.dumps(self.document).encode(), b""
        selected = args[args.index("--limit") + 1][1:]
        self.__class__.selected = Path(selected).read_text().splitlines()
        events = [{"kind": "stats", "recap": {n: {"ok": 1} for n in self.selected}}]
        with open(env["TP_HOST_EVENTS_PATH"], "w") as f:
            for event in events:
                f.write(json.dumps(event) + "\n")
        return 0, None, None


class RunnerNarrowingTest(unittest.TestCase):
    def test_success_snapshot_then_narrows_and_keeps_full_eligible_receipt(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name, content in [
                ("play.yml", b"---\n"),
                ("hosts.ini", b"[all]\na\nb\n"),
            ]:
                item = tarfile.TarInfo(name)
                item.size = len(content)
                item.mode = 0o644
                tar.addfile(item, io.BytesIO(content))
        FakeAttempt.archive = buf.getvalue()
        claim = {
            "version": 1,
            "attemptId": "a",
            "leaseToken": "x",
            "fence": 1,
            "leaseExpiresAt": time.time() + 30,
            "deadlineAt": time.time() + 30,
            "spec": {
                "imageDigest": "sha256:" + "1" * 64,
                "archiveSha256": hashlib.sha256(buf.getvalue()).hexdigest(),
                "playbook": "play.yml",
                "inventoryPaths": ["hosts.ini"],
                "limit": "web",
                "hardLimit": "production",
            },
        }

        def doc(x):
            return {
                "_meta": {"hostvars": {"a": {"x": x}, "b": {"x": 1}}},
                "all": {"children": ["web"]},
                "web": {"hosts": ["a", "b"]},
            }

        def run():
            FakeAttempt.calls = []
            FakeAttempt.invocations = []
            with (
                patch.object(runner, "IMAGE", "sha256:" + "1" * 64),
                patch.object(runner, "Attempt", FakeAttempt),
                patch.object(runner.os, "geteuid", return_value=0),
                patch.object(
                    runner.pwd,
                    "getpwnam",
                    return_value=SimpleNamespace(
                        pw_uid=os.getuid(), pw_gid=os.getgid()
                    ),
                ),
                patch.object(runner.os, "chown"),
                patch.object(runner.os, "fchown"),
            ):
                runner.execute(claim)
            return json.loads(
                next(
                    body
                    for method, path, body in FakeAttempt.calls
                    if path == "/complete"
                )
            )

        FakeAttempt.document = doc(1)
        result = run()
        self.assertEqual(FakeAttempt.selected, ["a", "b"])
        base = result["inventorySnapshot"]
        self.assertEqual(len(FakeAttempt.invocations), 2)
        self.assertEqual(
            FakeAttempt.invocations[1][-2:], ["--limit", "web:&production"]
        )
        FakeAttempt.document = doc(2)
        claim["spec"]["derivedBaseline"] = base
        result = run()
        self.assertEqual(FakeAttempt.selected, ["a"])
        self.assertEqual(set(result["inventorySnapshot"]["hosts"]), {"a", "b"})
        targets = json.loads(
            next(body for method, path, body in FakeAttempt.calls if path == "/targets")
        )
        self.assertEqual([x["name"] for x in targets], ["a"])
