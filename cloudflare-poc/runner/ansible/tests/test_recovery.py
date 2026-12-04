import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import runner

class RecoveryTest(unittest.TestCase):
    def test_preflight_failure_sends_receipts_before_completion(self):
        calls=[]
        claim={'version':1,'attemptId':'test','leaseToken':'lease','fence':1,'leaseExpiresAt':time.time()+30,'deadlineAt':time.time()+30,'spec':{'imageDigest':'sha256:'+'1'*64,'archiveSha256':'0'*64}}
        def fake(method,path,token,data=None,fence=None,content_type='application/json'):
            calls.append((method,path,data))
            return (200,b'bad archive') if path.endswith('/archive') else (204,b'')
        with patch.object(runner,'IMAGE','sha256:'+'1'*64),patch.object(runner.os,'geteuid',return_value=0),patch.object(runner.os,'chown'),patch.object(runner.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=1000,pw_gid=1000)),patch.object(runner,'request',side_effect=fake):
            with self.assertRaises(ValueError): runner.execute(claim)
        relevant=[p.rsplit('/',1)[-1] for _,p,_ in calls if p.endswith(('/targets','/log','/events','/payloads','/complete'))]
        self.assertEqual(relevant,['targets','log','events','payloads','complete'])
