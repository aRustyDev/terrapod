"""Prepare and verify scoped D1 audit results for a hosted fixture receipt."""
import json
import os
import re
import sys
from pathlib import Path

mode, receipt_path, result_path = sys.argv[1:]
receipt = json.loads(Path(receipt_path).read_text().splitlines()[-1])


def check(condition, message):
    if not condition:
        raise ValueError(message)


check(receipt.get('check') == 'hosted-configure' and receipt.get('status') == 'passed', 'Fixture did not pass')
ids = [receipt['run'], receipt['privateCancel'], receipt['privateReplacement'], receipt['privateExpiry']]
ids += [receipt[key] for key in ('privateRunnerId', 'sameRunReplacement') if receipt.get(key)]
check(all(isinstance(run, str) and re.fullmatch(r'cfg-[a-f0-9-]{36}', run) for run in ids), 'Invalid run ID')
check(len(ids) == len(set(ids)), 'Duplicate run IDs')
expected = {
    receipt['run']: ('hosted', 'succeeded', 1),
    receipt['privateCancel']: ('private', 'cancelled', 0),
    receipt['privateReplacement']: ('private', 'cancelled', 0),
    receipt['privateExpiry']: ('private', 'failed', 0),
}
if receipt.get('privateRunnerId'):
    expected[receipt['privateRunnerId']] = ('private', 'succeeded', 1)
if receipt.get('sameRunReplacement'):
    expected[receipt['sameRunReplacement']] = ('private', 'cancelled', 1)
if mode == 'prepare':
    placeholders = ','.join('?' for _ in expected)
    queries = [
        {'sql': """SELECT r.id,r.execution,r.status,r.secret_version,(w.lock_owner IS NULL) AS released,
                    count(a.run_id) AS deliveries,min(a.phase) AS phase,
                    min(a.secret_version=r.secret_version AND a.attempt_nonce=r.lease_nonce AND a.fence=r.fence
                        AND a.workspace_id=r.workspace_id AND a.delivery='configure-credentials'
                        AND s.delivery='configure-credentials' AND s.ciphertext_sha256 IS NOT NULL
                        AND a.ciphertext_sha256=s.ciphertext_sha256 AND length(s.ciphertext_sha256)=64) AS matched
                    FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id
                    JOIN secret_versions s ON s.id=r.secret_version AND s.workspace_id=r.workspace_id
                    LEFT JOIN secret_delivery_audit a ON a.run_id=r.id
                    WHERE r.id IN (""" + placeholders + ") GROUP BY r.id ORDER BY r.id", 'params': list(expected)},
        {'sql': 'SELECT (SELECT count(*) FROM managed_runs) AS managed_runs, (SELECT count(*) FROM state_versions) AS state_versions'},
        {'sql': 'SELECT * FROM secret_delivery_audit WHERE run_id IN (' + placeholders + ') ORDER BY run_id, accessed_at', 'params': list(expected)},
    ]
    fd = os.open(result_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as out:
        json.dump(queries, out)
elif mode == 'verify':
    results = json.loads(Path(result_path).read_text())
    verified = {}
    for row in results[0]['results']:
        run = row['id']
        check(run in expected and run not in verified, 'Unexpected or duplicate audit row')
        execution, status, deliveries = expected[run]
        check((row['execution'], row['status'], row['deliveries']) == (execution, status, deliveries), 'Audit run status or delivery count mismatch')
        check(row['released'] == 1, 'Workspace lock was not released')
        if deliveries:
            check(row['phase'] == 'configure' and row['matched'] == 1, 'Delivery audit binding mismatch')
        verified[run] = row
    check(len(verified) == len(expected), 'Missing audit rows')
    check(verified[receipt['run']]['secret_version'] == receipt['secretVersion'], 'Hosted secret version mismatch')
    check(results[1]['results'] == [{'managed_runs': 0, 'state_versions': 0}], 'Unexpected managed runs or state')
    delivery_counts = {run: 0 for run in expected}
    for row in results[2]['results']:
        check(row['run_id'] in expected, 'Unexpected raw audit row')
        check(row['secret_version'] == verified[row['run_id']]['secret_version'], 'Raw audit version mismatch')
        delivery_counts[row['run_id']] += 1
    check(delivery_counts == {run: value[2] for run, value in expected.items()}, 'Incomplete raw audit evidence')
    print(json.dumps({'check': 'hosted-configure-audit', 'status': 'passed', 'runs': len(verified), 'sameRunReplacement': bool(receipt.get('sameRunReplacement'))}))
else:
    raise SystemExit('Expected prepare or verify')
