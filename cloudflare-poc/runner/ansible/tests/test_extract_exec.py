import io
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from extract import extract

class ExtractExecutableTest(unittest.TestCase):
    def test_script_executable_mode_survives(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / 'source.tar.gz'
            with tarfile.open(archive, 'w:gz') as tar:
                item = tarfile.TarInfo('inventory/script')
                data = b'#!/bin/sh\nexit 0\n'
                item.size = len(data); item.mode = 0o755
                tar.addfile(item, io.BytesIO(data))
            extract(archive, root / 'out')
            self.assertTrue(os.access(root / 'out/inventory/script', os.X_OK))
