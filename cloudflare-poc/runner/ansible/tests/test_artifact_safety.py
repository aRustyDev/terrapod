import os
import tempfile
import unittest
from pathlib import Path
from runner import safe_read, exclusive_write

class ArtifactSafetyTest(unittest.TestCase):
    def test_rejects_symlinks_fifos_and_large_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp); (d/'file').write_bytes(b'abc'); (d/'link').symlink_to(d/'file'); os.mkfifo(d/'fifo')
            self.assertEqual(safe_read(d/'file'),b'abc')
            with self.assertRaises(OSError): safe_read(d/'link')
            with self.assertRaises(ValueError): safe_read(d/'fifo')
            with self.assertRaises(ValueError): safe_read(d/'file',2)
            with self.assertRaises(FileExistsError): exclusive_write(d/'link',b'data',os.getuid(),os.getgid())
