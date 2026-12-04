import tempfile
import unittest
from pathlib import Path
from inventory import identity, inventory_sources, validate_retry

class InventoryTest(unittest.TestCase):
    def test_precedence_and_confinement(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d).resolve()
            (p / 'a').touch(); (p / 'b').touch()
            (p / 'ansible.cfg').write_text('[defaults]\ninventory = b,a\n')
            self.assertEqual(inventory_sources(p, []), [p/'b', p/'a'])
            self.assertEqual(inventory_sources(p, ['a']), [p/'a'])
            for value in ('../outside', '/etc/passwd', 'missing'):
                with self.assertRaises(ValueError): inventory_sources(p, [value])
    def test_retry_rejects_drift_and_duplicates(self):
        selected = {'a': {'ansible_host': '10.1.1.1'}}
        t = {'name': 'a', 'identity': identity('a', selected['a'])}
        self.assertEqual(validate_retry(selected, [t]), {'a'})
        for targets in ([t, t], [{'name': 'a', 'identity': '0'*64}], [{'name':'b','identity':'0'*64}]):
            with self.assertRaises(ValueError): validate_retry(selected, targets)
