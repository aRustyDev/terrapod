import io
import tarfile
import tempfile
import unittest
from pathlib import Path

import extract as extraction


class ExtractTest(unittest.TestCase):
    def write_archive(self, root, entries):
        archive = root / "config.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            for name, kind, content in entries:
                member = tarfile.TarInfo(name)
                if kind == "file":
                    member.size = len(content)
                    tar.addfile(member, io.BytesIO(content))
                else:
                    member.type = tarfile.SYMTYPE
                    member.linkname = content
                    tar.addfile(member)
        return archive

    def test_nested_config_and_internal_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = self.write_archive(root, [("modules/main.tf", "file", b"test"), ("link", "link", "modules")])
            extraction.extract(archive, root / "work")
            self.assertEqual((root / "work/link/main.tf").read_bytes(), b"test")

    def test_traversal_and_links_outside_are_rejected(self):
        for entries in [[("../escape", "file", b"x")], [("link", "link", "../../outside")]]:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                with self.assertRaises(ValueError):
                    extraction.extract(self.write_archive(root, entries), root / "work")

    def test_corrupt_archive_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "bad.tar.gz"
            archive.write_bytes(b"\x1f\x8bgarbage")
            with self.assertRaises((tarfile.TarError, EOFError)):
                extraction.extract(archive, root / "work")

    def test_archive_limits_are_enforced_before_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = self.write_archive(root, [("one", "file", b"abc"), ("two", "file", b"def")])
            previous = extraction.MAX_EXTRACTED_BYTES
            extraction.MAX_EXTRACTED_BYTES = 5
            try:
                with self.assertRaisesRegex(ValueError, "exceeds extraction limits"):
                    extraction.extract(archive, root / "work")
                self.assertFalse((root / "work/one").exists())
            finally:
                extraction.MAX_EXTRACTED_BYTES = previous


if __name__ == "__main__":
    unittest.main()
