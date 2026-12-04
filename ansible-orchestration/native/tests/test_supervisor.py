import importlib.util
import json
import os
import sys
from pathlib import Path
import time
import types
import unittest
from unittest.mock import patch

runner = types.ModuleType('runner')
runner.POOL = 'pool-secret'
runner.IMAGE = 'sha256:' + 'a' * 64
runner.BASE = 'https://example.invalid'
runner.request = lambda *a, **k: None
runner.LostLease = type('LostLease', (Exception,), {})
sys.modules['runner'] = runner
spec = importlib.util.spec_from_file_location('orchestration', os.path.join(os.path.dirname(__file__), '..', 'orchestration.py'))
o = importlib.util.module_from_spec(spec)
spec.loader.exec_module(o)

class Tests(unittest.TestCase):
    def test_event_replays_identical_payload(self):
        calls = []
        def send(method, path, values=None, **kwargs):
            calls.append(values.copy())
            if len(calls) == 1:
                raise TimeoutError()
            return 200, b'{}'
        t = o.Transport('a', 0, time.time() + 20, time.time() + 20)
        with patch.object(o, 'send', send), patch.object(o.time, 'sleep'):
            t.event('result', status='succeeded', result={'targets': [], 'hosts': []})
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(t.sequence, 1)
        self.assertTrue(t.finished)

    def test_truncated_response_replays_same_event(self):
        calls = []
        def send(method, path, values=None, **kwargs):
            calls.append(values.copy())
            if len(calls) == 1:
                raise o.http.client.IncompleteRead(b"partial")
            return 200, b'{}'
        t = o.Transport('a', 0, time.time() + 20, time.time() + 20)
        with patch.object(o, 'send', send), patch.object(o.time, 'sleep'):
            t.event('heartbeat')
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(t.sequence, 1)

    def test_credential_conflict_stops_attempt(self):
        class Attempt:
            def __init__(self, c, uid, gid):
                self.gid = gid
                self.stopped = False
            def stop(self): self.stopped = True
            def run(self, *args): self.fail('must not start subprocess')
        runner.Attempt = Attempt
        def execute(config):
            a = runner.Attempt({}, 0, 0)
            with self.assertRaises(runner.LostLease):
                a.run(['ansible-inventory'], '.', {})
            self.assertTrue(a.stopped)
        runner.execute = execute
        def load():
            raise o.urllib.error.HTTPError('', 409, 'cancelled', {}, None)
        o.execute_with_vault({}, load, {})

    def test_cancel_conflict_does_not_advance_then_stopped(self):
        t = o.Transport('a', 3, time.time() + 20, time.time() + 20)
        with patch.object(o, 'send', side_effect=[(409, b''), (200, b'')]) as send:
            with self.assertRaises(o.urllib.error.HTTPError):
                t.event('heartbeat')
            t.event('stopped')
        self.assertEqual(send.call_args_list[1].args[2], {'kind': 'stopped', 'sequence': 4})

    def test_ambiguous_heartbeat_resolved_before_stopped(self):
        t = o.Transport('a', 0, time.time() - 1, time.time() + 20)
        calls = []
        def send(method, path, values=None, **kwargs):
            calls.append(values.copy())
            if len(calls) == 1:
                raise TimeoutError()
            return 200, b'{}'
        with patch.object(o, 'send', send):
            with self.assertRaises(runner.LostLease):
                t.event('heartbeat')
            t.event('stopped')
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(calls[2], {'kind': 'stopped', 'sequence': 2})

    def test_credential_fetch_occurs_inside_runner_execution(self):
        class Attempt:
            def __init__(self, c, uid, gid):
                self.gid = gid
                self.lost = types.SimpleNamespace(is_set=lambda: False)
            def run(self, *args): pass
        runner.Attempt = Attempt
        entered = []
        def execute(config):
            entered.append('watchdog started')
            with self.assertRaisesRegex(ValueError, 'credential error'):
                runner.Attempt({}, 0, 0).run(['ansible-inventory'], '.', {})
        runner.execute = execute
        def load():
            self.assertEqual(entered, ['watchdog started'])
            raise ValueError('credential error')
        o.execute_with_vault({}, load, {})

    def test_scoped_token_and_type_validation(self):
        payload = json.dumps({'ansible_vault_auth': {'prod': {'password': 'secret'}}}).encode()
        with patch.object(o, 'runner_request', return_value=(200, payload)) as request:
            self.assertEqual(o.vault_credentials('attempt', 'scoped')['prod']['password'], 'secret')
            self.assertEqual(request.call_args.args[2], 'scoped')
        invalid = json.dumps({'ansible_vault_auth': {'prod': {'password': 'bad\0password'}}}).encode()
        with patch.object(o, 'send', return_value=(200, invalid)):
            with self.assertRaises(ValueError): o.vault_credentials('attempt', 'scoped')
        with patch.object(o, 'send', return_value=(200, b'{"ssh": {}}')):
            with self.assertRaises(ValueError): o.vault_credentials('attempt', 'scoped')

    def test_vault_files_and_survey_passed_only_to_playbook(self):
        calls = []
        class Attempt:
            def __init__(self, c, uid, gid):
                self.gid = gid
                self.lost = types.SimpleNamespace(is_set=lambda: False)
            def run(self, args, cwd, env, output=None):
                calls.append((args, env))
                if args[0] == 'ansible-playbook':
                    path = args[args.index('--vault-id') + 1].split('@', 1)[1]
                    self_outer.assertEqual(Path(path).read_text(), 'secret')
                    self_outer.assertEqual(os.stat(path).st_mode & 0o777, 0o440)
                    answers = args[args.index('--extra-vars') + 1][1:]
                    self_outer.assertEqual(json.loads(Path(answers).read_text()), {'terrapod_survey': {'hold': True}})
                    self_outer.assertNotIn('secret', repr(args) + repr(env))
                    self_outer.path = path
        self_outer = self
        runner.Attempt = Attempt
        def write(path, data, uid, gid, mode):
            with open(path, 'wb') as f: f.write(data)
            os.chmod(path, mode)
        runner.exclusive_write = write
        def execute(config):
            a = runner.Attempt({}, os.getuid(), os.getgid())
            a.run(['ansible-inventory'], '.', {})
            a.run(['ansible-playbook', 'site.yml'], '.', {})
        runner.execute = execute
        with patch.object(o.os, 'chown'):
            o.execute_with_vault({}, lambda: {'prod': {'password': 'secret'}}, {'hold': True})
        self.assertEqual(calls[0][0], ['ansible-inventory'])
        self.assertFalse(os.path.exists(self.path))
        self.assertIs(runner.Attempt, Attempt)

if __name__ == '__main__': unittest.main()
