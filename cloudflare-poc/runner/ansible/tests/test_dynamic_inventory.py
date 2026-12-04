import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from inventory import enabled_plugins


@unittest.skipUnless(shutil.which("ansible-inventory"), "ansible-inventory unavailable")
class DynamicInventoryTest(unittest.TestCase):
    def test_script_and_plugin_require_independent_runner_opt_ins(self):
        ansible = shutil.which("ansible-inventory")
        python = shutil.which("python3")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            static = root / "hosts.yml"
            static.write_text('all:\n  hosts:\n    static:\n      eligible: true\n')
            plugin = root / "fixture.constructed.yml"
            plugin.write_text("plugin: ansible.builtin.constructed\ngroups:\n  derived: eligible\n")
            marker = root / "script-ran"
            script = root / "discover.py"
            script.write_text(
                f"#!{python}\nfrom pathlib import Path\n"
                f"Path({str(marker)!r}).touch()\n"
                "print('{\"discovered\":{\"hosts\":[\"dynamic\"]},\"_meta\":{\"hostvars\":{}}}')\n"
            )
            script.chmod(0o700)

            def discover(spec):
                result = subprocess.run(
                    [ansible, "-i", str(static), "-i", str(script), "-i", str(plugin), "--list"],
                    cwd=root,
                    env={"ANSIBLE_LOCAL_TEMP": tmp, "ANSIBLE_INVENTORY_ENABLED": enabled_plugins(spec)},
                    capture_output=True,
                    text=True,
                    check=True,
                    timeout=15,
                )
                return json.loads(result.stdout)

            plugin_only = discover({"dynamicInventory": True})
            self.assertEqual(plugin_only["derived"]["hosts"], ["static"])
            self.assertNotIn("discovered", plugin_only)
            self.assertFalse(marker.exists())

            script_only = discover({"inventoryScripts": True})
            self.assertEqual(script_only["discovered"]["hosts"], ["dynamic"])
            self.assertNotIn("derived", script_only)
            self.assertTrue(marker.exists())
