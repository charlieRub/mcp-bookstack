import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
export function evaluateAudit(report, exitCode) {
  const total = report?.metadata?.vulnerabilities?.total;
  if (
    report?.error ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !report.vulnerabilities ||
    typeof report.vulnerabilities !== 'object' ||
    Array.isArray(report.vulnerabilities) ||
    !Number.isInteger(exitCode) ||
    Object.keys(report.vulnerabilities).length !== total ||
    (exitCode !== 0 && total === 0)
  )
    return {
      status: 'unavailable',
      block: true,
      reason: 'Auditoría no verificable; no se interpreta como cero vulnerabilidades.',
    };
  if (total > 0)
    return {
      status: 'vulnerable',
      block: true,
      total,
      reason: 'Se bloquea la promoción con cualquier vulnerabilidad conocida.',
    };
  return {status: 'clean', block: false, total: 0};
}
export function evaluateOutdated(report, exitCode) {
  if (!report || typeof report !== 'object' || Array.isArray(report) || report.error || ![0, 1].includes(exitCode))
    return {status: 'unavailable', block: true};
  const updates = [];
  for (const [name, row] of Object.entries(report)) {
    if (!row || typeof row.latest !== 'string' || typeof row.current !== 'string')
      return {status: 'unavailable', block: true};
    updates.push({
      name,
      current: row.current,
      latest: row.latest,
      ...(typeof row.wanted === 'string' ? {wanted: row.wanted} : {}),
    });
  }
  return {status: updates.length ? 'updates_available' : 'current', block: false, updates};
}
export function checkDependencies(
  run = args =>
    spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 2097152,
    }),
) {
  function command(args) {
    const result = run(args);
    let json;
    try {
      json = JSON.parse(result.stdout ?? '');
    } catch {
      json = null; // la herramienta no devolvió JSON: se informa solo con el código de salida
    }
    return {json, code: result.error ? null : result.status};
  }
  const audit = command(['audit', '--json']);
  const outdated = command(['outdated', '--json']);
  return {
    timestamp: new Date().toISOString(),
    scope: 'Dependencias de producción, desarrollo y transitivas del lockfile; sin --omit=dev',
    audit: evaluateAudit(audit.json, audit.code),
    outdated: evaluateOutdated(outdated.json, outdated.code),
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const report = checkDependencies();
  fs.mkdirSync(new URL('../evidence/', import.meta.url), {recursive: true});
  fs.writeFileSync(new URL('../evidence/dependencies.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(`Auditoría: ${report.audit.status}; actualizaciones: ${report.outdated.status}.`);
  console.log('No se han cambiado versiones ni desplegado actualizaciones.');
  process.exitCode = report.audit.block || report.outdated.block ? 1 : 0;
}
