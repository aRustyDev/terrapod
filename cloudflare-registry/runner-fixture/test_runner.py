import hashlib
import io
import tempfile
import unittest
from pathlib import Path

from runner import verify_archive


class VerifyArchiveTests(unittest.TestCase):
    def test_accepts_only_the_exact_signed_archive(self):
        with tempfile.TemporaryDirectory() as path:
            work = Path(path)
            data = b'stock archive'
            digest = hashlib.sha256(data).hexdigest()
            filename = 'tofu_1.12.4_linux_amd64.zip'
            manifest = work / 'manifest'
            manifest.write_text(f'{digest}  {filename}\n')
            self.assertEqual(verify_archive(io.BytesIO(data), len(data), work, filename), digest)
            with self.assertRaisesRegex(ValueError, 'does not match'):
                verify_archive(io.BytesIO(b'changed'), 7, work, filename)
            with self.assertRaisesRegex(ValueError, 'truncated'):
                verify_archive(io.BytesIO(data), len(data) + 1, work, filename)
            with self.assertRaisesRegex(ValueError, 'one exact'):
                verify_archive(io.BytesIO(data), len(data), work, 'tofu_1.12.4_linux_arm64.zip')
