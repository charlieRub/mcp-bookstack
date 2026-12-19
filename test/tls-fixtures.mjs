import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
export function certificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tls-'));
  const run = args => execFileSync('openssl', args, {cwd: dir, stdio: 'ignore'});
  run([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
    '-days',
    '1',
    '-subj',
    '/CN=CA de ensayo efimera',
  ]);
  for (const [name, usage] of [
    ['server', 'serverAuth'],
    ['client', 'clientAuth'],
    ['other', 'clientAuth'],
  ]) {
    run([
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      name + '.key',
      '-out',
      name + '.csr',
      '-subj',
      '/CN=' + name,
    ]);
    fs.writeFileSync(
      path.join(dir, name + '.ext'),
      `subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=${usage}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\n`,
    );
    run([
      'x509',
      '-req',
      '-in',
      name + '.csr',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      name + '.crt',
      '-days',
      '1',
      '-extfile',
      name + '.ext',
    ]);
    fs.chmodSync(path.join(dir, name + '.key'), 0o600);
  }
  run([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    'rogue.key',
    '-out',
    'rogue.crt',
    '-days',
    '1',
    '-subj',
    '/CN=Cliente no confiable',
  ]);
  return {
    dir,
    path: name => path.join(dir, name),
    read: name => fs.readFileSync(path.join(dir, name)),
    close: () => fs.rmSync(dir, {recursive: true, force: true}),
  };
}
