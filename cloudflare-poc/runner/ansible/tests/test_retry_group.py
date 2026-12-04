import unittest

from inventory import restrict_retry_inventory


class RetryGroupTest(unittest.TestCase):
    def test_host_name_shared_by_group_does_not_add_other_hosts(self):
        hosts = {'node': {'ansible_host': 'example.test'}, 'other': {}}
        inventory = {
            'all': {'children': ['node']},
            'node': {'hosts': ['node', 'other']},
            '_meta': {'hostvars': hosts},
        }
        restrict_retry_inventory(inventory, hosts, ['node'])
        self.assertEqual(inventory['node']['hosts'], ['node'])
        self.assertEqual(inventory['_meta']['hostvars'], {'node': hosts['node']})
