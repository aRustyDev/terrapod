#!/bin/sh
set -eu
work=$(mktemp -d /tmp/tp-ssh-fixture.XXXXXX)
network=tp-fixture-$(basename "$work")
controller=tp-controller-$(basename "$work")
target=tp-target-$(basename "$work")
cleanup() { docker rm -f "$target" "$controller" >/dev/null 2>&1 || true; docker network rm "$network" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT INT TERM
mkdir -p "$work/archive" "$work/results"
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
cat > "$work/archive/inventory.ini" <<'EOT'
[all]
fixture ansible_host=fixture ansible_user=target ansible_python_interpreter=/usr/bin/python3
EOT
cat > "$work/archive/play.yml" <<'EOT'
- hosts: all
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        content: disposable fixture
        dest: /tmp/tp-fixture-proof
    - ansible.builtin.debug:
        msg: secret-fixture-value
      no_log: true
EOT
tar -C "$work/archive" -czf "$work/config.tar.gz" .
docker network create --internal "$network" >/dev/null
docker run -d --network "$network" --network-alias fixture --name "$target" -v "$work/key.pub:/etc/ssh/authorized_keys.d/target:ro" --entrypoint /bin/sh terrapod-ssh-fixture-local -c 'rm -f /etc/ssh/ssh_host_*; ssh-keygen -A; exec /usr/sbin/sshd -D -e' >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do
  if docker exec "$target" test -f /etc/ssh/ssh_host_ed25519_key.pub; then break; fi
  sleep 1
done
printf 'fixture ' > "$work/known_hosts"
docker exec "$target" cat /etc/ssh/ssh_host_ed25519_key.pub >> "$work/known_hosts"
docker run -d --network "$network" --network-alias controller --name "$controller" --entrypoint python3 -v "$work:/fixture:ro" -v "$work/results:/result" -v "$PWD/tests/mock_controller.py:/mock_controller.py:ro" terrapod-ansible-runner-local:latest /mock_controller.py >/dev/null
sleep 2
docker run --rm --network "$network" -v "$PWD:/opt/terrapod:ro" -v "$work/key:/secrets/key:ro" -v "$work/known_hosts:/secrets/known_hosts:ro" -e TERRAPOD_URL=http://controller:8080 -e TERRAPOD_ALLOW_FIXTURE_HTTP=1 -e TERRAPOD_POOL_TOKEN=fixture-pool -e TERRAPOD_IMAGE_DIGEST=sha256:1111111111111111111111111111111111111111111111111111111111111111 -e TERRAPOD_FIXTURE_SSH_KEY=/secrets/key -e TERRAPOD_FIXTURE_KNOWN_HOSTS=/secrets/known_hosts terrapod-ansible-runner-local:latest --once
python3 - "$work/results/result.json" <<'EOT'
import json,sys
r=json.load(open(sys.argv[1])); assert r['complete']['outcome']=='success',r
assert r['complete']['hosts'] and r['complete']['hosts'][0]['name']=='fixture',repr(r).replace('secret-fixture-value','[redacted]')
assert r['targets'][0]['name']=='fixture',r
assert set(r['artifacts'])=={'log','events','payloads'},r
assert 'secret-fixture-value' not in json.dumps(r),r
print('PASS: disposable SSH module, targets, artifacts, completion, no_log')
EOT
