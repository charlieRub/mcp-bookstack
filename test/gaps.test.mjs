import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {mockServer, spawnClient} from './helpers.mjs';

const vacio = (req, res) => {
  res.writeHead(200, {'Content-Type': 'application/json'});
  res.end(JSON.stringify({data: [], total: 0}));
};

test('Huecos de documentación: se registran sin datos personales y nunca con secretos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huecos-'));
  const file = path.join(dir, 'huecos.jsonl');
  const mock = await mockServer(vacio);
  const c = await spawnClient(mock.url, {env: {GAPS_FILE: file}});
  try {
    const r = await c.client.callTool({
      name: 'report_missing_doc',
      arguments: {
        tema: 'alta de empleados en Salesforce (pedido por ana.lopez@example.com)',
        terminos: ['salesforce'],
        motivo: 'no_encontrado',
      },
    });
    assert.equal(r.structuredContent.ok, true);
    const fila = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.equal(fila.motivo, 'no_encontrado');
    assert.doesNotMatch(fila.tema, /@/, 'sin correos');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(c.logs(), /hueco_documentacion/);
    const mal = await c.client.callTool({
      name: 'report_missing_doc',
      arguments: {tema: 'la contraseña del admin es Xk9#pa55w0rd!2026'},
    });
    assert.equal(mal.structuredContent.ok, false);
    assert.equal(mal.structuredContent.error.code, 'SECRET_DETECTED');
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1, 'el secreto no llega al archivo');
  } finally {
    await c.close();
    await mock.close();
    fs.rmSync(dir, {recursive: true});
  }
});

test('Escritura: apply_change se anuncia como destructiva y las propuestas como solo lectura', async () => {
  const mock = await mockServer(vacio);
  const c = await spawnClient(mock.url, {env: {BOOKSTACK_WRITE_BOOKS: '7'}});
  try {
    const {tools} = await c.client.listTools();
    assert.equal(tools.find(t => t.name === 'apply_change').annotations.destructiveHint, true);
    assert.equal(tools.find(t => t.name === 'propose_page_update').annotations.readOnlyHint, true);
    assert.ok(
      tools.every(t => t.title),
      'todas con título',
    );
  } finally {
    await c.close();
    await mock.close();
  }
});

test('Huecos: si el archivo no se puede escribir, la persona no ve un error y queda en el registro', async () => {
  const mock = await mockServer(vacio);
  const c = await spawnClient(mock.url, {env: {GAPS_FILE: '/no-existe/huecos.jsonl'}});
  try {
    const r = await c.client.callTool({
      name: 'report_missing_doc',
      arguments: {tema: 'alta de empleados en Salesforce'},
    });
    assert.equal(r.structuredContent.ok, true);
    assert.match(c.logs(), /hueco_documentacion/);
    assert.match(c.logs(), /huecos_no_guardados/);
  } finally {
    await c.close();
    await mock.close();
  }
});
