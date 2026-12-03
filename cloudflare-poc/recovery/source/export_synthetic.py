#!/usr/bin/env python3
"""Convert a synthetic beta.7 row/object fixture into a private transfer bundle."""
import hashlib
import json
import os
import pathlib
import sys
import uuid
from datetime import datetime, timezone

COMMIT = '9f90abaad84d50556ee3bcd705eb9569439b5f35'

def epoch(value):
    # Fixture timestamps are timezone-aware ISO 8601, not guessed numeric units.
    if not isinstance(value, str):
        raise ValueError('timestamps must be timezone-aware ISO 8601 strings')
    dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if dt.tzinfo is None or dt.utcoffset() is None or dt.microsecond:
        raise ValueError('timestamp must have timezone and whole seconds')
    return int(dt.astimezone(timezone.utc).timestamp())

def identifier(prefix, value):
    return prefix + '-' + str(uuid.UUID(value))

def export(data, destination, read_object=None):
    if data.get('synthetic') is not True:
        raise ValueError('only synthetic fixtures are supported')
    destination = pathlib.Path(destination)
    destination.mkdir(mode=0o700)  # fail if destination already exists
    os.chmod(destination, 0o700)
    objects = destination / 'objects'
    objects.mkdir(mode=0o700)
    def put(key):
        # Object bytes are fixture UTF-8 strings; production needs a real decrypting reader.
        raw = read_object(key) if read_object else data['objects'][key].encode('utf-8')
        digest = hashlib.sha256(raw).hexdigest()
        path = objects / digest
        if not path.exists():
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as f:
                f.write(raw)
        return digest
    workspaces = []
    for w in data['workspaces']:
        wid = str(uuid.UUID(w['id']))
        states = []
        for s in data['state_versions']:
            if s['workspace_id'] != w['id']:
                continue
            sid = str(uuid.UUID(s['id']))
            digest = put(f'state/{wid}/{sid}.tfstate')
            if s.get('sha256') and s['sha256'] != digest:
                raise ValueError('state digest mismatch')
            states.append({'id': identifier('sv', sid), 'serial': s['serial'], 'lineage': s['lineage'], 'sha256': digest, 'createdAt': epoch(s['created_at']), 'committedAt': epoch(s['created_at']), 'deletedAt': None})
        states.sort(key=lambda s: s['serial'])
        if len({s['serial'] for s in states}) != len(states):
            raise ValueError('duplicate state serial')
        configs = []
        for c in data['configuration_versions']:
            if c['workspace_id'] == w['id'] and c['status'] == 'uploaded':
                cid = str(uuid.UUID(c['id']))
                configs.append({'id': identifier('cv', cid), 'sha256': put(f'config/{wid}/{cid}.tar.gz'), 'createdAt': epoch(c['created_at'])})
        configs.sort(key=lambda c: c['id'])
        workspaces.append({'id': identifier('ws', wid), 'name': w['name'], 'currentVersionId': states[-1]['id'] if states else None, 'lockOwner': w['lock_id'] if w['locked'] else None, 'fence': 0, 'stateDiverged': w['state_diverged'], 'createdAt': epoch(w['created_at']), 'states': states, 'configurations': configs})
    workspaces.sort(key=lambda w: w['id'])
    manifest = {'schemaVersion': 1, 'sourceCommit': COMMIT, 'checkpoint': data['checkpoint'], 'workspaces': workspaces}
    fd = os.open(destination / 'manifest.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
        f.write('\n')

if __name__ == '__main__':
    export(json.loads(pathlib.Path(sys.argv[1]).read_text()), sys.argv[2])
