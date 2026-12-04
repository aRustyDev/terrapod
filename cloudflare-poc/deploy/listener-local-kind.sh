#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
fixture_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/listener-local.XXXXXXXX")
fixture_pid=''
cleanup() {
  if [[ -n "$fixture_pid" ]]; then kill "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; fi
  rm -rf "$fixture_dir"
}
trap cleanup EXIT
gateway=$(docker inspect terrapod-phase1-control-plane --format '{{json .NetworkSettings.Networks}}' |
  jq -er '.kind.Gateway | select(type=="string" and test("^[0-9.]+$"))') || {
    echo 'The disposable kind node has no IPv4 Docker bridge gateway' >&2
    exit 1
  }
TP_LISTENER_FIXTURE_HOST="$gateway" TP_LISTENER_FIXTURE_NAMESPACE=terrapod-phase1 node test/listener-configure-local.mjs "$fixture_dir" >"$fixture_dir/fixture.log" 2>&1 &
fixture_pid=$!
for _ in $(seq 1 120); do
  [[ -s "$fixture_dir/ready.json" ]] && break
  kill -0 "$fixture_pid" 2>/dev/null || { if [[ -s "$fixture_dir/result.json" ]]; then node -e 'console.error("Listener configure fixture failed at " + require(process.argv[1]).stage)' "$fixture_dir/result.json"; else echo 'Local fixture stopped before readiness' >&2; fi; exit 1; }
  sleep 1
done
test -s "$fixture_dir/ready.json"
origin=$(node -e 'const f=require(process.argv[1]); const u=new URL(f.origin); if(u.protocol!=="https:" || u.hostname!==process.argv[2] || u.username || u.password || u.pathname!=="/" || u.search || u.hash) process.exit(1); process.stdout.write(u.origin)' "$fixture_dir/ready.json" "$gateway")
ca_file=$(node -e 'process.stdout.write(require(process.argv[1]).caPath)' "$fixture_dir/ready.json")
token_file=$(node -e 'process.stdout.write(require(process.argv[1]).joinTokenPath)' "$fixture_dir/ready.json")
case "$ca_file" in "$fixture_dir"/*) ;; *) exit 1;; esac
case "$token_file" in "$fixture_dir"/*) ;; *) exit 1;; esac
test -f "$ca_file" && test -f "$token_file"
kubectl create namespace terrapod-phase1
kubectl -n terrapod-phase1 create secret generic phase1-listener-join --from-file="token=$token_file" >/dev/null
kubectl -n terrapod-phase1 create configmap phase1-local-ca --from-file="ca.pem=$ca_file" >/dev/null
python3 - "$origin" "$fixture_dir/listener.yaml" <<'PY'
from pathlib import Path
import sys
source = Path('deploy/kind/listener.yaml').read_text()
changes = {
    'value: https://terrapod-scale.example.test': 'value: ' + sys.argv[1],
    'value: terrapod-phase1-runner': 'value: terrapod-configure',
    'value: "1.12.4"': 'value: "fixture"',
    '      serviceAccountName: terrapod-listener\n': '''      serviceAccountName: terrapod-listener
      volumes:
        - name: fixture-ca
          configMap:
            name: phase1-local-ca
''',
    '          imagePullPolicy: Never\n': '''          imagePullPolicy: Never
          volumeMounts:
            - name: fixture-ca
              mountPath: /etc/fixture-ca
              readOnly: true
''',
    '          env:\n': '''          env:
            - name: SSL_CERT_FILE
              value: /etc/fixture-ca/ca.pem
            - name: TERRAPOD_CA_BUNDLE_ENABLED
              value: "true"
            - name: TERRAPOD_CA_BUNDLE_SOURCE_PATH
              value: /etc/fixture-ca/ca.pem
            - name: TERRAPOD_IMAGE__PULL_POLICY
              value: Never
            - name: TERRAPOD_POD_SECURITY_CONTEXT
              value: '{"fsGroup":1000}'
''',
}
for old, new in changes.items():
    if source.count(old) != 1:
        raise SystemExit('Unexpected listener manifest structure')
    source = source.replace(old, new)
Path(sys.argv[2]).write_text(source)
PY
kubectl apply -f "$fixture_dir/listener.yaml" >/dev/null
kubectl -n terrapod-phase1 rollout status deployment/terrapod-listener --timeout=120s
for _ in $(seq 1 300); do
  [[ -s "$fixture_dir/result.json" ]] && break
  kill -0 "$fixture_pid" 2>/dev/null || { echo 'Local fixture stopped before result' >&2; exit 1; }
  sleep 1
done
test -s "$fixture_dir/result.json"
node -e 'const r=require(process.argv[1]); if(r.status!=="passed") {console.error("Listener configure fixture failed at " + r.stage); process.exit(1);} console.log(JSON.stringify(r));' "$fixture_dir/result.json"
