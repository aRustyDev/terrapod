import os
import pwd
import threading
import time
import unittest
from unittest.mock import patch
from runner import Attempt, LostLease

@unittest.skipUnless(os.geteuid() == 0, 'requires root with ansible uid')
class LeaseTest(unittest.TestCase):
    def test_rejection_kills_process_group(self):
        user=pwd.getpwnam('ansible')
        claim={'attemptId':'fixture','leaseToken':'lease','fence':1,'leaseExpiresAt':time.time()+60,'deadlineAt':time.time()+90}
        a=Attempt(claim,user.pw_uid,user.pw_gid)
        result=[]
        def child():
            try: a.run(['/bin/sh','-c','sleep 30 & wait'],'/tmp',{'PATH':'/usr/bin:/bin'})
            except LostLease: result.append('lost')
        worker=threading.Thread(target=child); worker.start()
        for _ in range(100):
            if a.proc: break
            time.sleep(.01)
        self.assertIsNotNone(a.proc)
        pid=a.proc.pid
        with patch.object(a,'call',side_effect=RuntimeError('rejected')): a.heartbeat()
        worker.join(timeout=3)
        self.assertFalse(worker.is_alive()); self.assertEqual(result,['lost'])
        with self.assertRaises(ProcessLookupError): os.kill(pid,0)
