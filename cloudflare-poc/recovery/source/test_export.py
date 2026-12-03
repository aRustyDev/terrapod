import importlib.util
import json
import pathlib
import tempfile
import subprocess
import sys
import os
import unittest

spec = importlib.util.spec_from_file_location('export_synthetic', pathlib.Path(__file__).with_name('export_synthetic.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class ExportTest(unittest.TestCase):
    def test_bundle(self):
        w = '00000000-0000-4000-8000-000000000001'
        s = '00000000-0000-4000-8000-000000000002'
        t = '2026-01-01T00:00:00Z'
        data = {'synthetic': True, 'checkpoint': {'sequence': 1, 'committedAt': 1767225600}, 'workspaces': [{'id': w, 'name': 'example', 'locked': True, 'lock_id': 'test-lock', 'state_diverged': False, 'created_at': t}], 'state_versions': [{'workspace_id': w, 'id': s, 'serial': 1, 'lineage': 'test', 'created_at': t}], 'configuration_versions': [], 'objects': {f'state/{w}/{s}.tfstate': '{}'}}
        with tempfile.TemporaryDirectory() as d:
            dest = pathlib.Path(d) / 'bundle'
            m.export(data, dest)
            manifest = json.loads((dest / 'manifest.json').read_text())
            state = manifest['workspaces'][0]['states'][0]
            self.assertEqual(manifest['workspaces'][0]['currentVersionId'], 'sv-' + s)
            self.assertEqual((dest / 'objects' / state['sha256']).read_bytes(), b'{}')
            self.assertEqual(dest.stat().st_mode & 0o777, 0o700)
            self.assertRaises(FileExistsError, m.export, data, dest)
        self.assertRaises(ValueError, m.epoch, 1767225600000)
        self.assertRaises(ValueError, m.epoch, '2026-01-01T00:00:00')

    def test_local_extractor_preserves_binary_configuration(self):
        w = '00000000-0000-4000-8000-000000000001'
        c = '00000000-0000-4000-8000-000000000003'
        t = '2026-01-01T00:00:00Z'
        rows = {'synthetic': True, 'workspaces': [{'id': w, 'name': 'example', 'locked': False, 'lock_id': None, 'state_diverged': False, 'created_at': t}], 'state_versions': [], 'configuration_versions': [{'workspace_id': w, 'id': c, 'status': 'uploaded', 'created_at': t}]}
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            store = root / 'store'
            blob = store / 'config' / w / (c + '.tar.gz')
            blob.parent.mkdir(parents=True)
            blob.write_bytes(b'\x00\xffbinary')
            psql = root / 'psql'
            psql.write_text('#!/bin/sh\nprintf %s ' + "'" + json.dumps(rows) + "'" + '\n')
            psql.chmod(0o700)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'])
            subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name('extract_fixture.py')), '--socket-dir', d, '--database', 'fixture', '--store', str(store), '--bundle', str(root / 'bundle'), '--sequence', '1', '--committed-at', '1767225600', '--fixture-quiesced'], env=env, check=True)
            manifest = json.loads((root / 'bundle' / 'manifest.json').read_text())
            digest = manifest['workspaces'][0]['configurations'][0]['sha256']
            self.assertEqual((root / 'bundle' / 'objects' / digest).read_bytes(), b'\x00\xffbinary')

if __name__ == '__main__':
    unittest.main()
