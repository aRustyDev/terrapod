"""Isolated OpenBao API smoke test. BAO_BIN must point to a local executable."""
import json, os, secrets, socket, subprocess, time, urllib.request, urllib.error

bao = os.environ['BAO_BIN']
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
token = secrets.token_urlsafe(32)
base = f'http://127.0.0.1:{port}/v1/'
proc = subprocess.Popen([bao, 'server', '-dev', '-dev-listen-address', f'127.0.0.1:{port}', '-dev-root-token-id', token], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method, headers={'X-Vault-Token': token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            raw = resp.read(); return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        return e.code, {}
try:
    for _ in range(100):
        try:
            if api('GET', 'sys/health')[0] == 200: break
        except (OSError, urllib.error.URLError): pass
        time.sleep(.1)
    else: raise AssertionError('server did not start')
    assert api('POST', 'sys/mounts/kv', {'type':'kv', 'options':{'version':'2'}})[0] == 204
    for value in ('old', 'current'):
        assert api('POST', 'kv/data/example', {'data':{'value':value}})[0] == 200
    _, read = api('GET', 'kv/data/example')
    assert read['data']['data']['value'] == 'current' and read['data']['metadata']['version'] == 2
    assert not read['lease_id'] and read['lease_duration'] == 0
    assert api('POST', 'sys/mounts/pki', {'type':'pki'})[0] == 204
    assert api('POST', 'pki/root/generate/internal', {'common_name':'compat.local', 'ttl':'1h'})[0] == 200
    assert api('POST', 'pki/roles/test', {'allowed_domains':'compat.local', 'allow_subdomains':True, 'generate_lease':True, 'ttl':'5s', 'max_ttl':'5s'})[0] in (200, 204)
    def issue():
        status, result = api('POST', 'pki/issue/test', {'common_name':'test.compat.local', 'ttl':'5s'})
        assert status == 200 and result['lease_id'] and result['lease_duration'] > 0
        return result
    first, second, expiring = issue(), issue(), issue()
    assert len({first['lease_id'], second['lease_id'], expiring['lease_id']}) == 3
    def lookup(lease): return api('POST', 'sys/leases/lookup', {'lease_id':lease})[0]
    assert lookup(first['lease_id']) == 200 and lookup(second['lease_id']) == 200
    assert api('PUT', 'sys/leases/revoke', {'lease_id':first['lease_id']})[0] == 204
    assert lookup(first['lease_id']) != 200 and lookup(second['lease_id']) == 200
    time.sleep(7)
    assert lookup(expiring['lease_id']) != 200
    print('PASS: KV v2 latest value; three distinct PKI leases; selective revoke; TTL expiry')
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except subprocess.TimeoutExpired: proc.kill(); proc.wait()
