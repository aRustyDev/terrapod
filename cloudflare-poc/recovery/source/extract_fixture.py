#!/usr/bin/env python3
"""Export a quiesced local PostgreSQL/filesystem beta.7 test fixture."""
import argparse
import json
import os
import pathlib
import subprocess

from export_synthetic import export

SQL = r"""
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SELECT json_build_object(
  'synthetic', true,
  'workspaces', COALESCE((SELECT json_agg(row_to_json(w) ORDER BY w.id) FROM
    (SELECT id, name, locked, lock_id, state_diverged,
     to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM workspaces) w), '[]'::json),
  'state_versions', COALESCE((SELECT json_agg(row_to_json(s) ORDER BY s.id) FROM
    (SELECT id, workspace_id, serial, lineage, sha256,
     to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM state_versions) s), '[]'::json),
  'configuration_versions', COALESCE((SELECT json_agg(row_to_json(c) ORDER BY c.id) FROM
    (SELECT id, workspace_id, status,
     to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM configuration_versions) c), '[]'::json)
)::text;
COMMIT;
"""

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--socket-dir', required=True, help='local PostgreSQL Unix socket directory')
    p.add_argument('--database', required=True)
    p.add_argument('--store', required=True, help='quiesced plaintext filesystem object store')
    p.add_argument('--bundle', required=True, help='new private output directory')
    p.add_argument('--sequence', type=int, required=True, help='independently established checkpoint sequence')
    p.add_argument('--committed-at', type=int, required=True, help='checkpoint time as integer UTC epoch seconds')
    p.add_argument('--fixture-quiesced', action='store_true', required=True, help='attest the local fixture and its object store are quiesced and plaintext')
    args = p.parse_args()
    socket = pathlib.Path(args.socket_dir)
    if not socket.is_absolute() or not socket.is_dir():
        p.error('socket directory must be an existing absolute local directory')
    if args.sequence < 0 or not 0 <= args.committed_at <= 253402300799:
        p.error('invalid checkpoint sequence or epoch seconds')
    env = os.environ.copy()
    env.update(PGHOST=str(socket), PGDATABASE=args.database)
    result = subprocess.run(['psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], input=SQL, text=True, capture_output=True, env=env, check=True)
    data = json.loads(result.stdout.strip())
    data['checkpoint'] = {'sequence': args.sequence, 'committedAt': args.committed_at}
    store = pathlib.Path(args.store).resolve(strict=True)
    def read_object(key):
        path = (store / key).resolve(strict=True)
        if not path.is_relative_to(store) or not path.is_file():
            raise ValueError('object outside store or not a file')
        return path.read_bytes()
    export(data, args.bundle, read_object)

if __name__ == '__main__':
    main()
