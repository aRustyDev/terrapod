import os
import pwd
import subprocess
import tempfile
import unittest
from pathlib import Path

@unittest.skipUnless(os.geteuid() == 0, 'requires root with ansible uid')
class RedactionTest(unittest.TestCase):
    def test_no_log_censored_in_log_and_events(self):
        user=pwd.getpwnam('ansible')
        with tempfile.TemporaryDirectory() as tmp:
            os.chown(tmp,user.pw_uid,user.pw_gid)
            play=Path(tmp)/'play.yml'; play.write_text('- hosts: all\n  gather_facts: false\n  tasks:\n    - debug:\n        msg: secret-fixture-value\n      no_log: true\n'); os.chown(play,user.pw_uid,user.pw_gid)
            env={'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':tmp,'ANSIBLE_LOCAL_TEMP':tmp+'/local','ANSIBLE_CALLBACK_PLUGINS':'/opt/terrapod/callbacks','TP_HOST_EVENTS_PATH':tmp+'/events.jsonl'}
            p=subprocess.run(['ansible-playbook','-i','localhost,','-c','local',str(play)],env=env,user=user.pw_uid,group=user.pw_gid,extra_groups=[],capture_output=True,text=True)
            self.assertEqual(p.returncode,0,p.stderr)
            events=(Path(tmp)/'events.jsonl').read_text()
            self.assertIn('censored',events)
            self.assertNotIn('secret-fixture-value',events+p.stdout+p.stderr)
