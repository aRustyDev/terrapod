#!/usr/bin/env python3
"""Exercise extraction against an already running disposable PostgreSQL container.

Usage: python3.14 check_postgres_fixture.py CONTAINER. Creates tables in its
postgres database; use ONLY a disposable empty container, never a live database.
"""
import hashlib
import json
import os
import pathlib
import shlex
import subprocess
import sys
import tempfile

container = sys.argv[1]
w = '00000000-0000-4000-8000-000000000001'
s1 = '00000000-0000-4000-8000-000000000002'
s2 = '00000000-0000-4000-8000-000000000003'
c = '00000000-0000-4000-8000-000000000004'
t = '2026-01-01 00:00:00+00'
# Exact column names/types needed by the extractor, from pinned db/models.py;
# deliberately a subset, not an Alembic-built beta.7 database.
sql = f"""
CREATE TABLE workspaces (id uuid PRIMARY KEY, name varchar(90) NOT NULL, locked boolean NOT NULL, lock_id varchar(255), state_diverged boolean NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE state_versions (id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), serial integer NOT NULL, lineage varchar(63) NOT NULL, sha256 varchar(64) NOT NULL, created_at timestamptz NOT NULL, UNIQUE(workspace_id,serial));
CREATE TABLE configuration_versions (id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), status varchar(20) NOT NULL, created_at timestamptz NOT NULL);
INSERT INTO workspaces VALUES ('{w}','fixture',false,NULL,false,'{t}');
INSERT INTO state_versions VALUES ('{s1}','{w}',1,'fixture','','{t}'), ('{s2}','{w}',2,'fixture','','{t}');
INSERT INTO configuration_versions VALUES ('{c}','{w}','uploaded','{t}');
"""
subprocess.run(['docker', 'exec', '-i', container, 'psql', '-X', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], input=sql, text=True, check=True, stdout=subprocess.DEVNULL)
with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d)
    store = root / 'store'
    for key, value in [(f'state/{w}/{s1}.tfstate', b'{"serial":1}'), (f'state/{w}/{s2}.tfstate', b'{"serial":2}'), (f'config/{w}/{c}.tar.gz', b'\x1f\x8b\x00\xfffixture')]:
        path = store / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)
    # psql runs in the container over its Unix socket; no host port/network.
    wrapper = root / 'psql'
    wrapper.write_text('#!/bin/sh\nexec docker exec -i ' + shlex.quote(container) + ' psql -U postgres "$@"\n')
    wrapper.chmod(0o700)
    env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'])
    subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name('extract_fixture.py')), '--socket-dir', d, '--database', 'postgres', '--store', str(store), '--bundle', str(root / 'bundle'), '--sequence', '42', '--committed-at', '1767225600', '--fixture-quiesced'], check=True, env=env)
    bundle = root / 'bundle'
    manifest = json.loads((bundle / 'manifest.json').read_text())
    workspace = manifest['workspaces'][0]
    assert [s['serial'] for s in workspace['states']] == [1, 2]
    assert workspace['currentVersionId'] == 'sv-' + s2
    assert manifest['checkpoint'] == {'sequence': 42, 'committedAt': 1767225600}
    for obj, content in zip(workspace['states'] + workspace['configurations'], [b'{"serial":1}', b'{"serial":2}', b'\x1f\x8b\x00\xfffixture']):
        assert obj['sha256'] == hashlib.sha256(content).hexdigest()
        assert (bundle / 'objects' / obj['sha256']).read_bytes() == content
    print('PostgreSQL subset fixture: two historical states and binary configuration verified')
