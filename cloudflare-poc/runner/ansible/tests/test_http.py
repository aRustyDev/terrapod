import unittest
from unittest.mock import patch
import runner

class HttpTest(unittest.TestCase):
    def test_fixed_runner_user_agent_and_fence(self):
        seen=[]
        class Response:
            status=204
            def __enter__(self): return self
            def __exit__(self,*args): pass
            def read(self): return b''
        def open_request(req, timeout): seen.append(req); return Response()
        with patch.object(runner.CONTROL_HTTP,'open',side_effect=open_request), patch.object(runner,'BASE','https://fixture.invalid'):
            runner.request('POST','/heartbeat','fixture-secret',b'{}',7)
        self.assertEqual(seen[0].get_header('User-agent'),'TerraPod-Configure/1')
        self.assertEqual(seen[0].get_header('X-terrapod-fence'),'7')
