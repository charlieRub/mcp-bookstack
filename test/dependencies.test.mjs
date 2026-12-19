import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateAudit, evaluateOutdated, checkDependencies} from '../scripts/dependencies.mjs';
const clean = {vulnerabilities: {}, metadata: {vulnerabilities: {total: 0}}};
test('Auditoría completa limpia permite continuar', () => assert.equal(evaluateAudit(clean, 0).block, false));
test('Cualquier alerta conocida bloquea, incluidas las de gravedad baja', () => {
  const r = evaluateAudit(
    {vulnerabilities: {x: {severity: 'low'}}, metadata: {vulnerabilities: {total: 1, low: 1}}},
    1,
  );
  assert.equal(r.block, true);
  assert.equal(r.status, 'vulnerable');
});
test('Auditoría sin red, inválida o con error nunca significa cero alertas', () => {
  for (const [r, status] of [
    [undefined, 0],
    [{}, 0],
    [clean, null],
    [{...clean, error: {code: 'ENETUNREACH'}}, 1],
    [clean, 1],
  ])
    assert.equal(evaluateAudit(r, status).status, 'unavailable');
});
test('Una versión más nueva se informa sin actualizarla ni bloquear por antigüedad', () => {
  const r = evaluateOutdated({zod: {current: '4.6.6', wanted: '4.6.6', latest: '4.6.7'}}, 1);
  assert.equal(r.updates[0].latest, '4.6.7');
  assert.equal(r.block, false);
  assert.equal(evaluateOutdated({}, 0).status, 'current');
});
test('La imposibilidad de consultar versiones se diferencia de estar actualizado', () => {
  assert.equal(evaluateOutdated(undefined, 1).block, true);
  assert.equal(evaluateOutdated({error: {code: 'E401'}}, 1).block, true);
});
test('La comprobación incluye desarrollo y transitivas y no ejecuta fix ni install', () => {
  const commands = [];
  const r = checkDependencies(args => {
    commands.push(args);
    return {stdout: JSON.stringify(args[0] === 'audit' ? clean : {}), status: 0};
  });
  assert.deepEqual(commands, [
    ['audit', '--json'],
    ['outdated', '--json'],
  ]);
  assert.equal(r.audit.block, false);
});
