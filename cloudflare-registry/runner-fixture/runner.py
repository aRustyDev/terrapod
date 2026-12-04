"""Private HTTP service for two fixed, offline qualification checks."""

import base64
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


RELEASES = {
    'terraform': ('1.14.9', 'C874011F0AB405110D02105534365D9472D7468F', '374EC75B485913604A831CC7C820C6D5CD27AB87'),
    'tofu': ('1.12.4', 'E3E6E43D84CB852EADB0051D0C0AF313E5FD9F80', 'E3E6E43D84CB852EADB0051D0C0AF313E5FD9F80'),
}
MAX_METADATA = 48 * 1024
MAX_ARCHIVE = 64 * 1024 * 1024
PLAN = '''
resource "terraform_data" "qualification" {
  input = "isolated-runner"
}
output "result" {
  value = terraform_data.qualification.output
}
'''


def command(args, work, env):
    result = subprocess.run(args, cwd=work, env=env, timeout=45, capture_output=True, check=False)
    if result.returncode != 0:
        raise ValueError(f'{Path(args[0]).name} {args[1]} exited {result.returncode}')
    return result.stdout


def verify_manifest(meta, work, env, fingerprint, signing_fingerprint):
    for name in ('manifest', 'signature'):
        (work / name).write_bytes(base64.b64decode(meta[name], validate=True))
    (work / 'vendor.asc').write_text(meta['key'], encoding='ascii')
    command(['gpg', '--batch', '--dearmor', '--output', 'vendor.gpg', 'vendor.asc'], work, env)
    status = command(['gpg', '--batch', '--no-default-keyring', '--keyring', str(work / 'vendor.gpg'),
                      '--status-fd', '1', '--verify', 'signature', 'manifest'], work, env).decode('ascii')
    failures = ('REVKEYSIG', 'EXPKEYSIG', 'EXPSIG', 'SIGEXPIRED', 'BADSIG', 'ERRSIG')
    if any(re.search(rf'^\[GNUPG:\] {failure}\b', status, re.MULTILINE) for failure in failures):
        raise ValueError('vendor signature expired or revoked')
    for line in status.splitlines():
        parts = line.split()
        if line.startswith('[GNUPG:] VALIDSIG ') and parts[2] == signing_fingerprint and parts[-1] == fingerprint:
            return
    raise ValueError('unexpected vendor signer')


def verify_archive(stream, length, work, filename):
    checksums = (work / 'manifest').read_text(encoding='utf-8')
    matches = re.findall(rf'^([0-9a-fA-F]{{64}})[ \t]+\*?{re.escape(filename)}$', checksums, re.MULTILINE)
    if len(matches) != 1:
        raise ValueError('signed manifest must contain one exact archive entry')
    digest = hashlib.sha256()
    with (work / 'engine.zip').open('wb') as archive:
        while length:
            chunk = stream.read(min(length, 256 * 1024))
            if not chunk:
                raise ValueError('truncated engine archive')
            archive.write(chunk)
            digest.update(chunk)
            length -= len(chunk)
    if digest.hexdigest() != matches[0].lower():
        raise ValueError('archive does not match signed checksum')
    return digest.hexdigest()


def qualify(meta, stream, length):
    engine = meta['tool']
    version, fingerprint, signing_fingerprint = RELEASES[engine]
    if meta['version'] != version or length != meta['bytes'] or not 0 < length <= MAX_ARCHIVE:
        raise ValueError('invalid fixture coordinates or archive length')
    if (platform.system(), platform.machine()) != ('Linux', 'x86_64'):
        raise ValueError('fixture requires Linux amd64')

    with tempfile.TemporaryDirectory(prefix='registry-runner-') as path:
        work = Path(path)
        (work / 'gnupg').mkdir(mode=0o700)
        (work / 'cli.rc').write_text('disable_checkpoint = true\n', encoding='ascii')
        env = {'HOME': path, 'PATH': os.defpath, 'GNUPGHOME': str(work / 'gnupg'),
               'TF_IN_AUTOMATION': '1', 'TF_CLI_CONFIG_FILE': str(work / 'cli.rc')}
        verify_manifest(meta, work, env, fingerprint, signing_fingerprint)
        digest = verify_archive(stream, length, work, f'{engine}_{version}_linux_amd64.zip')
        binary = work / engine
        with zipfile.ZipFile(work / 'engine.zip') as archive:
            entry = archive.getinfo(engine)
            if not 0 < entry.file_size <= 256 * 1024 * 1024:
                raise ValueError('unexpected engine executable size')
            with archive.open(entry) as source, binary.open('wb') as target:
                shutil.copyfileobj(source, target)
        binary.chmod(0o700)
        exe = str(binary)
        info = json.loads(command([exe, 'version', '-json'], work, env))
        if info.get('terraform_version') != version or info.get('platform') != 'linux_amd64':
            raise ValueError('stock executable did not report the requested release')
        (work / 'fixture.tf').write_text(PLAN, encoding='ascii')
        command([exe, 'init', '-backend=false', '-input=false', '-no-color'], work, env)
        command([exe, 'plan', '-input=false', '-no-color', '-out=plan'], work, env)
        command([exe, 'apply', '-input=false', '-no-color', 'plan'], work, env)
        output = json.loads(command([exe, 'output', '-json', 'result'], work, env))
        if output != 'isolated-runner':
            raise ValueError('stock apply did not produce the expected output')
        return {'tool': engine, 'version': version, 'platform': 'linux_amd64', 'sha256': digest,
                'bytes': length, 'signer': fingerprint, 'output': output}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(204 if self.path == '/healthz' else 404)
        self.end_headers()

    def do_POST(self):
        if self.path != '/check':
            self.send_error(404)
            return
        try:
            self.connection.settimeout(60)
            total = int(self.headers.get('Content-Length', '0'))
            if not 0 < total <= MAX_METADATA + MAX_ARCHIVE:
                raise ValueError('invalid check request length')
            prefix = self.rfile.readline(MAX_METADATA + 1)
            if len(prefix) > MAX_METADATA or not prefix.endswith(b'\n'):
                raise ValueError('invalid check metadata length')
            receipt = qualify(json.loads(prefix), self.rfile, total - len(prefix))
            status = 200
        except (ValueError, KeyError, OSError, subprocess.TimeoutExpired, zipfile.BadZipFile) as error:
            receipt = {'detail': str(error) if type(error) is ValueError else 'Runner verification failed'}
            status = 422
        payload = json.dumps(receipt).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == '__main__':
    HTTPServer(('0.0.0.0', 8080), Handler).serve_forever()
