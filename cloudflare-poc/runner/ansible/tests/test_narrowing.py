import json
import tempfile
import unittest
from pathlib import Path
from narrowing import config_digest, snapshot, narrowed_hosts, receipt_safe


class NarrowingTest(unittest.TestCase):
    def setUp(self):
        self.c = "a" * 64
        self.doc = {
            "_meta": {
                "hostvars": {"a": {"x": 1, "password": "dont-expose"}, "b": {"x": 1}}
            },
            "all": {"children": ["web"]},
            "web": {"hosts": ["a", "b"]},
        }

    def snap(self, doc=None, eligible=("a", "b"), config=None):
        return snapshot(config or self.c, doc or self.doc, eligible)

    def test_only_changed_hosts_are_selected(self):
        base = self.snap()
        self.doc["_meta"]["hostvars"]["a"]["x"] = 2
        current = self.snap()
        self.assertEqual(narrowed_hosts(current, base, ["a", "b"]), ["a"])
        self.assertNotIn("dont-expose", json.dumps(current))

    def test_scope_intersection_and_new_host(self):
        base = self.snap(eligible=["a"])
        current = self.snap()
        self.assertEqual(narrowed_hosts(current, base, ["a", "b"]), ["b"])
        self.assertIsNone(narrowed_hosts(current, base, ["a"]))

    def test_membership_without_variables_changes_host(self):
        self.doc["other"] = {"hosts": ["a"]}
        old = {
            "_meta": self.doc["_meta"],
            "all": {"children": ["web"]},
            "web": {"hosts": ["a", "b"]},
            "other": {"hosts": []},
        }
        base = self.snap(old)
        self.assertEqual(narrowed_hosts(self.snap(), base, ["a", "b"]), ["a"])

    def test_all_fallbacks(self):
        base = self.snap()
        self.doc["_meta"]["hostvars"]["a"]["x"] = 2
        current = self.snap()
        for baseline in (
            None,
            {},
            {"configDigest": "bad", "groupsDigest": "b" * 64, "hosts": {}},
            {**base, "configDigest": "b" * 64},
            {**base, "groupsDigest": "c" * 64},
        ):
            self.assertIsNone(narrowed_hosts(current, baseline, ["a", "b"]))
        for kw in ({"configure_all": True}, {"partial": True}, {"retry": True}):
            self.assertIsNone(narrowed_hosts(current, base, ["a", "b"], **kw))
        self.assertIsNone(narrowed_hosts(base, base, ["a", "b"]))

    def test_group_nesting_and_config_bytes(self):
        base = self.snap()
        self.doc["all"]["children"].append("other")
        self.assertIsNone(narrowed_hosts(self.snap(), base, ["a", "b"]))
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            (p / "play.yml").write_text("one")
            first = config_digest(p)
            (p / "play.yml").write_text("two")
            self.assertNotEqual(config_digest(p), first)
            (p / "link").symlink_to("play.yml")
            with self.assertRaises(ValueError):
                config_digest(p)

    def test_removed_host_does_not_narrow_to_empty(self):
        base = self.snap()
        current = self.snap(eligible=["a"])
        self.assertIsNone(narrowed_hosts(current, base, ["a"]))

    def test_receipt_requires_clean_recap_for_every_selected_host(self):
        clean = {"a": {"ok": 1}, "b": {"ok": 1}}
        self.assertTrue(receipt_safe(["a", "b"], clean, set()))
        self.assertFalse(receipt_safe(["a", "b"], {"a": {"ok": 1}}, set()))
        self.assertFalse(receipt_safe(["a"], clean, {"a"}))
        for key in ("failures", "unreachable", "ignored"):
            self.assertFalse(receipt_safe(["a"], {"a": {key: 1}}, set()))

    def test_order_is_stable(self):
        a = self.snap()
        doc = {
            "web": {"hosts": ["b", "a"]},
            "all": {"children": ["web"]},
            "_meta": self.doc["_meta"],
        }
        self.assertEqual(a, self.snap(doc, eligible=["b", "a"]))


if __name__ == "__main__":
    unittest.main()
