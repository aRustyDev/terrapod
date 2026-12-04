import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from inventory import inventory_sources

@unittest.skipUnless(shutil.which('ansible-inventory'), 'ansible-inventory unavailable')
class AnsibleInventoryTest(unittest.TestCase):
    def test_ordered_sources_and_declared_last(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'one.ini').write_text('[all]\nfixture ansible_host=192.0.2.1 priority=one\n')
            (root / 'two.ini').write_text('[all]\nfixture priority=two\n')
            (root / 'ansible.cfg').write_text('[defaults]\ninventory=one.ini,two.ini\n')
            declared = root / 'declared.json'
            declared.write_text(json.dumps({'all': {'hosts': {'fixture': {'priority': 'declared'}}}}))
            args = ['ansible-inventory']
            for source in [*inventory_sources(root, []), declared]: args += ['-i', str(source)]
            args += ['--list']
            result = subprocess.run(args, cwd=root, check=True, capture_output=True, text=True, env={**os.environ, 'ANSIBLE_LOCAL_TEMP': str(root / 'tmp')})
            host = json.loads(result.stdout)['_meta']['hostvars']['fixture']
            self.assertEqual(host['ansible_host'], '192.0.2.1')
            self.assertEqual(host['priority'], 'declared')
