import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {startHttpBearer} from '../src/http-bearer.mjs';
import {mockServer, config, json} from './helpers.mjs';

const TOKEN = 'a'.repeat(16) + 'B1c2D3e4F5g6H7i8J9k0';
function tokenFile(mode = 0o600, value = TOKEN) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bearer-'));
  const f = path.join(d, 'token');
  fs.writeFileSync(f, value, {mode});
  fs.chmodSync(f, mode);
  return f;
}
const freePort = () =>
  new Promise(r => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
async function start(bsUrl, extra = {}, audit) {
  const port = await freePort();
  const h = startHttpBearer(
    config(bsUrl, {audit: Boolean(audit)}),
    {host: '127.0.0.1', port, bearer_token_file: tokenFile(), allowed_hosts: [`127.0.0.1:${port}`], ...extra},
    {audit},
  );
  await new Promise(r => h.server.once('listening', r));
  return {h, url: `http://127.0.0.1:${port}`};
}

test('Modo HTTP: rechaza sin token, token incorrecto, host ajeno, navegador, otra ruta, otro método y otro tipo', async () => {
  const bs = await mockServer((req, res) => json(res, {data: [], total: 0}));
  const {h, url} = await start(bs.url);
  const body = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'});
  const ok = {Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json'};
  const st = (p, headers, method = 'POST') =>
    fetch(url + p, {method, headers, ...(method === 'POST' ? {body} : {})}).then(r => r.status);
  const {Authorization, ...noAuth} = ok;
  assert.equal(await st('/mcp', noAuth), 401);
  assert.equal(await st('/mcp', {...ok, Authorization: 'Bearer ' + 'x'.repeat(36)}), 401);
  const hostAjeno = await new Promise(r => {
    const u = new URL(url);
    const q = http.request(
      {host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers: {...ok, Host: 'atacante.example'}},
      res => {
        res.resume();
        r(res.statusCode);
      },
    );
    q.end(body);
  });
  assert.equal(hostAjeno, 403, 'Host no permitido (protección DNS rebinding)');
  assert.equal(await st('/mcp', {...ok, Origin: 'https://evil.example'}), 403);
  assert.equal(await st('/otra', ok), 404);
  assert.equal(await st('/mcp', ok, 'GET'), 405);
  assert.equal(await st('/mcp', {...ok, 'Content-Type': 'text/plain'}), 415);
  await h.close();
  await bs.close();
});

test('Modo HTTP: sesión MCP real como la de Open WebUI (Streamable HTTP + Bearer) y auditoría por usuario', async () => {
  const bs = await mockServer((req, res) => json(res, {data: [{id: 1, name: 'Libro'}], total: 1}));
  const logs = [];
  const {h, url} = await start(bs.url, {}, e => logs.push(e));
  const client = new Client({name: 'open-webui-simulado', version: '1'});
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': 'tecnico@example.com'}},
    }),
  );
  const names = (await client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes('search') && names.includes('read_page'));
  const r = await client.callTool({name: 'health', arguments: {}});
  assert.equal(r.structuredContent.ok, true);
  assert.ok(
    logs.some(e => e.tool === 'health' && e.usuario === 'tecnico@example.com'),
    'la auditoría registra quién preguntó',
  );
  await client.close();
  await h.close();
  await bs.close();
});

test('Modo HTTP: el token debe tener permisos 600 y al menos 32 caracteres', () => {
  assert.throws(
    () => startHttpBearer(config('https://wiki.test'), {bearer_token_file: tokenFile(0o644), allowed_hosts: ['x']}),
    /600/,
  );
  assert.throws(
    () =>
      startHttpBearer(config('https://wiki.test'), {
        bearer_token_file: tokenFile(0o600, 'corto'),
        allowed_hosts: ['x'],
      }),
    /32 caracteres/,
  );
});

test('Modo HTTP: la propuesta sobrevive entre peticiones y solo la aplica quien la preparó', async () => {
  const page = {id: 5, name: 'FW', book_id: 7, revision_count: 1, markdown: '# FW\n\n## Notas\n\nTexto.\n', tags: []};
  const bs = await mockServer((req, res) => {
    if (req.method === 'PUT') {
      let b = '';
      req.on('data', c => (b += c));
      req.on('end', () => {
        page.revision_count++;
        page.markdown = JSON.parse(b).markdown;
        json(res, page);
      });
      return;
    }
    if (req.url.startsWith('/api/pages/5')) return json(res, page);
    json(res, {data: [], total: 0});
  });
  const port = await freePort();
  const h = startHttpBearer(config(bs.url, {write_enabled: true, write_books: [7]}), {
    host: '127.0.0.1',
    port,
    bearer_token_file: tokenFile(),
    allowed_hosts: [`127.0.0.1:${port}`],
  });
  await new Promise(r => h.server.once('listening', r));
  const conectar = async email => {
    const c = new Client({name: 'owui', version: '1'});
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': email}},
      }),
    );
    return c;
  };
  const ana = await conectar('ana@example.com'),
    luis = await conectar('luis@example.com');
  const p = (
    await ana.callTool({
      name: 'propose_page_update',
      arguments: {
        page_id: 5,
        operations: [{op: 'append', markdown: 'Nota.'}],
        changelog: {cambio: 'Prueba entre peticiones'},
      },
    })
  ).structuredContent;
  assert.equal(p.ok, true);
  const ajeno = (await luis.callTool({name: 'apply_change', arguments: {change_id: p.data.change_id, confirmed: true}}))
    .structuredContent;
  assert.equal(ajeno.error.code, 'ACCESS_DENIED', 'otra persona no puede aplicar la propuesta');
  const propio = (await ana.callTool({name: 'apply_change', arguments: {change_id: p.data.change_id, confirmed: true}}))
    .structuredContent;
  assert.equal(propio.ok, true, JSON.stringify(propio.error));
  assert.equal(page.revision_count, 2);
  // Sin identidad (Open WebUI sin ENABLE_FORWARD_USER_INFO_HEADERS) no se puede escribir: falla cerrado; la lectura sigue.
  const anon = new Client({name: 'owui', version: '1'});
  await anon.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {headers: {Authorization: `Bearer ${TOKEN}`}},
    }),
  );
  const sin = (
    await anon.callTool({
      name: 'propose_page_update',
      arguments: {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'Sin identidad'}},
    })
  ).structuredContent;
  assert.equal(sin.error.code, 'IDENTITY_REQUIRED');
  assert.equal(sin.aplicado, false);
  assert.equal(page.revision_count, 2);
  await anon.close();
  await ana.close();
  await luis.close();
  await h.close();
  await bs.close();
});

test('Modo HTTP: con escritura cabe una página de write_max_chars; en solo lectura el máximo sigue en 64 KiB', async () => {
  const {maxBodyBytes} = await import('../src/mcp-handler.mjs');
  assert.equal(maxBodyBytes(config('https://wiki.test')), 65536);
  const escritura = config('https://wiki.test', {write_enabled: true, write_books: [7]});
  assert.ok(
    maxBodyBytes(escritura) > Buffer.byteLength(JSON.stringify({markdown: 'ñ'.repeat(escritura.write_max_chars)})),
  );
});

test('Modo HTTP: si la conexión se corta al guardar, no se afirma «no se ha guardado nada» y no se puede repetir', async () => {
  let altas = 0;
  const bs = await mockServer((req, res) => {
    if (req.method === 'POST') {
      altas++;
      return req.socket.destroy();
    }
    json(res, req.url.startsWith('/api/books/7') ? {id: 7, name: 'Redes'} : {data: [], total: 0});
  });
  const port = await freePort(),
    logs = [];
  const h = startHttpBearer(
    config(bs.url, {write_enabled: true, write_books: [7]}),
    {port, bearer_token: TOKEN, allowed_hosts: [`127.0.0.1:${port}`]},
    {audit: e => logs.push(e)},
  );
  await new Promise(r => h.server.once('listening', r));
  const client = new Client({name: 'corte', version: '1'});
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': 'ana@example.com'}},
    }),
  );
  const usar = async (name, args) => (await client.callTool({name, arguments: args})).structuredContent;
  const {data} = await usar('propose_new_page', {name: 'Página nueva', markdown: 'hola'});
  const r = await usar('apply_change', {change_id: data.change_id, confirmed: true});
  assert.equal(r.error.code, 'UNCERTAIN');
  assert.equal(r.aplicado, 'desconocido');
  assert.doesNotMatch(r.error.message, /No se ha guardado nada/);
  assert.equal((await usar('apply_change', {change_id: data.change_id, confirmed: true})).aplicado, false);
  assert.equal(altas, 1, 'solo se intentó una vez');
  assert.ok(
    logs.some(e => e.event === 'bookstack_write' && e.resultado === 'incierto' && e.usuario === 'ana@example.com'),
  );
  await client.close();
  await h.close();
  await bs.close();
});
