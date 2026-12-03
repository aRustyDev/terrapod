#!/usr/bin/env python3
"""Generate a static inventory from the pinned checkout; never reads deployment data."""
import ast
import json
import pathlib
import subprocess
import sys

COMMIT = '9f90abaad84d50556ee3bcd705eb9569439b5f35'
root = pathlib.Path(sys.argv[1])
# Source archives lack .git; verify against the separately retained archive before use.
if (root / '.git').exists() and subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip() != COMMIT:
    raise SystemExit('wrong source commit')

def tree(path):
    return ast.parse((root / path).read_text())

def fields(cls):
    return [n.target.id for n in cls.body if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and not n.target.id.startswith('_')]

models = tree('services/terrapod/db/models.py')
tables = {}
for cls in (n for n in models.body if isinstance(n, ast.ClassDef)):
    table = next((n.value.value for n in cls.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == '__tablename__' for t in n.targets) and isinstance(n.value, ast.Constant)), None)
    if table:
        tables[table] = {'fields': fields(cls), 'disposition': 'deferred except mapped workspace/state/configuration fields' if table in ('workspaces', 'state_versions', 'configuration_versions') else 'deferred'}
config = tree('services/terrapod/config.py')
settings = {n.name: fields(n) for n in config.body if isinstance(n, ast.ClassDef) and any(isinstance(b, ast.Name) and b.id in ('BaseModel', 'BaseSettings') for b in n.bases)}
keys = tree('services/terrapod/storage/keys.py')
key_builders = {n.name: ast.get_docstring(n).split('\n')[0] if ast.get_docstring(n) else '' for n in keys.body if isinstance(n, ast.FunctionDef) and ('key' in n.name or 'prefix' in n.name)}
blob = tree('services/terrapod/services/blob_classes.py')
classes = {}
for n in blob.body:
    if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.target.id == 'CLASSES':
        for call in n.value.elts:
            attrs = {k.arg: ast.unparse(k.value) for k in call.keywords}
            name = ast.literal_eval(next(k.value for k in call.keywords if k.arg == 'name'))
            classes[name] = {'definition': attrs, 'disposition': 'export state and uploaded configurations only' if name in ('state', 'configuration_versions') else 'deferred'}
print(json.dumps({'sourceCommit': COMMIT, 'tables': tables, 'configClassesAndKeys': settings, 'objectKeyBuilders': key_builders, 'blobClasses': classes, 'identityDisposition': {'users and API tokens': 'deferred; do not copy credentials', 'OIDC, token signing, CA and encryption keys': 'deferred; retain separately under operator custody', 'VCS, agent and provider credentials': 'deferred; re-establish separately', 'GCP': 'excluded', 'Pulumi and Terragrunt': 'deferred'}}, indent=2, sort_keys=True))
