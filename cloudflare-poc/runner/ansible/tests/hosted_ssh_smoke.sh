#!/bin/sh
set -eu
origin=$1
secrets=$2
helper=$3
work=$(mktemp -d /tmp/tp-hosted-fixture.XXXXXX)
network=tp-hosted-$(basename "$work")
target=tp-hosted-target-$(basename "$work")
runner=tp-hosted-runner-$(basename "$work")
helper_pid=
cleanup() {
  if [ -n "$helper_pid" ]; then kill "$helper_pid" >/dev/null 2>&1 || true; fi
  docker rm -f "$runner" "$target" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT INT TERM
mkdir -p "$work/archive"
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
cat > "$work/archive/hosts.yml" <<'EOT'
all:
  hosts:
    fixture:
      ansible_host: fixture
      ansible_user: target
      ansible_python_interpreter: /usr/bin/python3
EOT
cat > "$work/archive/site.yml" <<'EOT'
- hosts: all
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        content: hosted disposable fixture
        dest: /tmp/tp-hosted-proof
    - ansible.builtin.debug:
        msg: hosted-secret-fixture-value
      no_log: true
EOT
tar -C "$work/archive" -czf "$work/config.tar.gz" .
image_digest=$(docker image inspect terrapod-ansible-runner-staging:latest --format '{{.Id}}')
docker network create --internal "$network" >/dev/null
docker run -d --network "$network" --network-alias fixture --name "$target" -v "$work/key.pub:/etc/ssh/authorized_keys.d/target:ro" --entrypoint /bin/sh terrapod-ssh-fixture-local -c 'rm -f /etc/ssh/ssh_host_*; ssh-keygen -A; exec /usr/sbin/sshd -D -e' >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do
  if docker exec "$target" test -f /etc/ssh/ssh_host_ed25519_key.pub; then break; fi
  sleep 1
done
printf 'fixture ' > "$work/known_hosts"
docker exec "$target" cat /etc/ssh/ssh_host_ed25519_key.pub >> "$work/known_hosts"
python3 - "$secrets" "$work/env" "$origin" "$image_digest" <<'EOT'
import json,os,sys
s=json.load(open(sys.argv[1])); fd=os.open(sys.argv[2],os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'w') as f:
    f.write('TERRAPOD_POOL_TOKEN='+s['CONFIGURE_POOL_TOKEN']+'\n')
    f.write('TERRAPOD_URL='+sys.argv[3]+'\nTERRAPOD_IMAGE_DIGEST='+sys.argv[4]+'\n')
    f.write('TERRAPOD_FIXTURE_SSH_KEY=/secrets/key\nTERRAPOD_FIXTURE_KNOWN_HOSTS=/secrets/known_hosts\n')
EOT
node "$helper" "$origin" "$work/config.tar.gz" "$image_digest" "$secrets" > "$work/helper.log" 2>&1 &
helper_pid=$!
docker create --name "$runner" --network "$network" --env-file "$work/env" -v "$work/key:/secrets/key:ro" -v "$work/known_hosts:/secrets/known_hosts:ro" terrapod-ansible-runner-staging >/dev/null
docker network connect bridge "$runner"
docker start "$runner" >/dev/null
if wait "$helper_pid"; then
  helper_pid=
  docker exec "$target" sh -c 'test "$(cat /tmp/tp-hosted-proof)" = "hosted disposable fixture"'
  cat "$work/helper.log"
  echo 'PASS: hosted Worker configure and disposable SSH target verified'
else
  helper_pid=
  cat "$work/helper.log"
  docker logs "$runner" 2>&1
  exit 1
fi
