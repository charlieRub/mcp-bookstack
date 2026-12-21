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
import {makePng} from './image-fixtures.mjs';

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
  // Como Open WebUI con ENABLE_FORWARD_USER_INFO_HEADERS: persona, chat y mensaje (cada respuesta, un mensaje nuevo).
  const conectar = async (email, mensaje = 'm1', chat = 'c1') => {
    const c = new Client({name: 'owui', version: '1'});
    const sesion = chat ? {'X-OpenWebUI-Chat-Id': chat, 'X-OpenWebUI-Message-Id': mensaje} : {};
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': email, ...sesion}},
      }),
    );
    return c;
  };
  const ana = await conectar('ana@example.com'),
    anaDespues = await conectar('ana@example.com', 'm2'),
    anaOtroChat = await conectar('ana@example.com', 'm2', 'c2'),
    anaSinSesion = await conectar('ana@example.com', '', null),
    luis = await conectar('luis@example.com', 'm2');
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
  const aplicar = async c =>
    (await c.callTool({name: 'apply_change', arguments: {change_id: p.data.change_id, confirmed: true}}))
      .structuredContent;
  // Sin formulario: ni en el mismo mensaje, ni desde otro chat, ni sin decir chat y mensaje.
  assert.equal((await aplicar(ana)).error.code, 'NOT_CONFIRMED', 'en el mismo mensaje de la propuesta no se aplica');
  assert.equal((await aplicar(anaOtroChat)).error.code, 'NOT_CONFIRMED', 'desde otro chat no se aplica');
  assert.equal((await aplicar(anaSinSesion)).error.code, 'SESSION_REQUIRED', 'sin chat y mensaje no se aplica');
  assert.equal(page.revision_count, 1, 'nada escrito todavía');
  const propio = await aplicar(anaDespues);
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
  for (const c of [ana, anaDespues, anaOtroChat, anaSinSesion, luis]) await c.close();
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
  const abrir = async mensaje => {
    const c = new Client({name: 'corte', version: '1'});
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'X-OpenWebUI-User-Email': 'ana@example.com',
            'X-OpenWebUI-Chat-Id': 'c1',
            'X-OpenWebUI-Message-Id': mensaje,
          },
        },
      }),
    );
    return c;
  };
  const client = await abrir('m1'),
    despues = await abrir('m2');
  const usar = async (name, args) =>
    (await (name === 'apply_change' ? despues : client).callTool({name, arguments: args})).structuredContent;
  // El texto que acompaña a un libro o capítulo nuevo no se pierde en silencio: se dice cómo crearlo con su página.
  for (const kind of ['book', 'chapter', 'shelf']) {
    const r = await usar('propose_new_page', {kind, name: 'Ansible', markdown: 'Pasos'});
    assert.equal(r.error.code, 'USE_PAGE');
    assert.match(r.error.message, /kind="page"/);
  }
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
  await despues.close();
  await h.close();
  await bs.close();
});

test('Modo HTTP: repetir búsquedas con los mismos resultados en un mensaje se avisa, sin ocultar nada', async () => {
  const full = {
    id: 5,
    name: 'Ampliar disco',
    book_id: 7,
    markdown: '## Pasos\n\ngrowpart /dev/sda 3',
    html: '',
    tags: [],
  };
  const bs = await mockServer((req, res) => {
    if (req.url.startsWith('/api/pages/5')) return json(res, full);
    if (req.url.startsWith('/api/pages')) return json(res, {data: [{...full, updated_at: 'a'}], total: 1});
    json(res, {data: [], total: 0});
  });
  const {h, url} = await start(bs.url);
  const buscar = async (query, mensaje) => {
    const c = new Client({name: 'owui', version: '1'});
    const headers = {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': 'ana@example.com'};
    await c.connect(
      new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        requestInit: {headers: {...headers, 'X-OpenWebUI-Message-Id': mensaje}},
      }),
    );
    const r = await c.callTool({name: 'search', arguments: {query}});
    await c.close();
    return r.structuredContent.data;
  };
  let r = await buscar('ampliar disco', 'm1');
  assert.equal(r.results.length, 1);
  assert.equal(r.sin_novedad, undefined);
  r = await buscar('ampliar disco growpart', 'm1');
  assert.equal(r.results.length, 1, 'los resultados se dan igual');
  assert.match(r.sin_novedad, /ya salieron/);
  assert.ok(r.results[0].texto);
  r = await buscar('ampliar disco', 'm1');
  assert.match(r.sin_novedad, /Van 2 búsquedas seguidas.*no parece haber más/);
  for (let i = 0; i < 6; i++) r = await buscar('ampliar disco', 'm1');
  assert.ok(r.results[0].texto, 'por mucho que busque, el texto se da siempre');
  r = await buscar('ampliar disco', 'm2');
  assert.equal(r.sin_novedad, undefined, 'otro mensaje empieza de cero');
  assert.ok(r.results[0].texto);
  await h.close();
  await bs.close();
});

test('Formulario de confirmación: solo guarda si la persona acepta, y cerrarlo no se cuenta como un rechazo', async () => {
  const page = {id: 5, name: 'FW', book_id: 7, revision_count: 1, markdown: '# FW\n\nTexto.\n', tags: []};
  const bs = await mockServer((req, res) => {
    if (req.method === 'PUT') page.revision_count++;
    req.resume();
    if (req.url.startsWith('/api/pages/5')) return json(res, page);
    json(res, {data: [], total: 0});
  });
  const port = await freePort();
  const h = startHttpBearer(config(bs.url, {write_enabled: true, write_books: [7], confirm_form: true}), {
    host: '127.0.0.1',
    port,
    bearer_token_file: tokenFile(),
    allowed_hosts: [`127.0.0.1:${port}`],
  });
  await new Promise(r => h.server.once('listening', r));
  let respuesta;
  const c = new Client(
    {name: 'owui', version: '1'},
    {capabilities: {elicitation: {form: {}}}, versionNegotiation: {mode: 'auto'}},
  );
  c.setRequestHandler('elicitation/create', async () => respuesta);
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, 'X-OpenWebUI-User-Email': 'ana@example.com'}},
    }),
  );
  const p = (
    await c.callTool({
      name: 'propose_page_update',
      arguments: {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'Prueba'}},
    })
  ).structuredContent;
  const aplicar = async r => {
    respuesta = r;
    return (await c.callTool({name: 'apply_change', arguments: {change_id: p.data.change_id, confirmed: true}}))
      .structuredContent.data;
  };
  assert.match((await aplicar({action: 'decline'})).estado, /no ha aceptado/);
  const cerrado = await aplicar({action: 'cancel'});
  assert.match(cerrado.estado, /no consta que la persona lo rechazara/);
  assert.match(cerrado.siguiente_paso, /mismo change_id/);
  assert.match((await aplicar({action: 'accept', content: {aplicar: false}})).estado, /no ha aceptado/);
  assert.equal(page.revision_count, 1, 'nada de lo anterior escribe');
  assert.equal((await aplicar({action: 'accept', content: {aplicar: true}})).aplicado, true);
  assert.equal(page.revision_count, 2);
  await c.close();
  await h.close?.();
  await bs.close?.();
});

test('Modo HTTP: /adjuntos exige token, host, tipo de imagen y escritura; numera por persona y chat', async () => {
  const bs = await mockServer((req, res) => json(res, {data: [], total: 0}));
  const boot = async extra => {
    const port = await freePort();
    const h = startHttpBearer(
      config(bs.url, extra),
      {host: '127.0.0.1', port, bearer_token_file: tokenFile(), allowed_hosts: [`127.0.0.1:${port}`]},
      {audit: () => {}},
    );
    await new Promise(r => h.server.once('listening', r));
    return {h, url: `http://127.0.0.1:${port}/adjuntos`};
  };
  const {h, url} = await boot({write_enabled: true, write_books: [1], chat_images: true});
  const img = makePng(1);
  const ok = {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'image/png',
    'X-OpenWebUI-User-Email': 'ana@x.es',
    'X-OpenWebUI-Chat-Id': 'c1',
  };
  const post = (headers = ok, body = img, u = url) =>
    fetch(u, {method: 'POST', headers, body}).then(async r => [r.status, (await r.json()).n]);
  assert.deepEqual(await post(), [200, 1]);
  assert.deepEqual(await post(ok, makePng(2)), [200, 2]);
  assert.deepEqual(await post(), [200, 1]);
  assert.deepEqual(await post({...ok, 'X-OpenWebUI-Chat-Id': 'c2'}, makePng(2)), [200, 1]);
  assert.equal((await post({...ok, Authorization: 'Bearer mal'}))[0], 401);
  assert.equal((await post({...ok, Origin: 'https://evil.example'}))[0], 403);
  for (const t of ['image/svg+xml', 'image/gif', 'text/html', 'image/png; x=y'])
    assert.equal((await post({...ok, 'Content-Type': t}))[0], 415);
  assert.equal((await post(ok, Buffer.from('no soy una imagen')))[0], 400);
  assert.equal((await post({...ok, 'X-OpenWebUI-User-Email': ''}))[0], 400);
  const big = await post(ok, Buffer.concat([img, Buffer.alloc(9 * 1024 * 1024)])).catch(() => [413]);
  assert.equal(big[0], 413);
  assert.deepEqual(await post(), [200, 1], 'sigue atendiendo después');
  await h.close();
  const ro = await boot({write_enabled: true, write_books: [1]}); // sin activar chat_images
  assert.equal((await post(ok, img, ro.url))[0], 404);
  await ro.h.close();
  await bs.close();
});

test('Quién puede usarlo: lista de personas, lista de quien escribe y formulario obligatorio, comprobados en el servidor', async () => {
  let writes = 0;
  const bs = await mockServer((req, res) => {
    if (req.method !== 'GET') writes++;
    req.resume();
    if (req.url.startsWith('/api/pages/5'))
      return json(res, {id: 5, name: 'FW', book_id: 7, revision_count: 1, markdown: '# FW\n\nTexto.\n', tags: []});
    json(res, {data: [], total: 0});
  });
  const port = await freePort();
  const audit = [];
  const h = startHttpBearer(
    config(bs.url, {
      audit: true,
      write_enabled: true,
      write_books: [7],
      require_form: true,
      chat_images: true,
      allowed_users: ['ana@example.com', '*@sistemas.example.com'],
      write_users: ['Ana@example.com'],
    }),
    {host: '127.0.0.1', port, bearer_token_file: tokenFile(), allowed_hosts: [`127.0.0.1:${port}`]},
    {audit: x => audit.push(x)},
  );
  await new Promise(r => h.server.once('listening', r));
  const as = async (email, form, name, args) => {
    const c = new Client(
      {name: 'owui', version: '1'},
      form ? {capabilities: {elicitation: {form: {}}}, versionNegotiation: {mode: 'auto'}} : {},
    );
    if (form) c.setRequestHandler('elicitation/create', async () => ({action: 'accept', content: {aplicar: true}}));
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: {headers: {Authorization: `Bearer ${TOKEN}`, ...(email ? {'X-OpenWebUI-User-Email': email} : {})}},
      }),
    );
    const r = (await c.callTool({name, arguments: args})).structuredContent;
    await c.close();
    return r.ok ? 'ok' : r.error.code;
  };
  const read = [false, 'health', {}];
  const change = [
    'propose_page_update',
    {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'Prueba'}},
  ];
  assert.equal(await as('ANA@example.com', ...read), 'ok');
  assert.equal(await as('luis@sistemas.example.com', ...read), 'ok');
  for (const no of [
    'intruso@example.com',
    'ana@example.com.malo.example',
    'x@malo.sistemas.example.com',
    '@sistemas.example.com.x',
    'ana',
    null,
  ])
    assert.equal(await as(no, ...read), 'USER_NOT_ALLOWED', String(no));
  assert.equal(await as('luis@sistemas.example.com', true, ...change), 'USER_READ_ONLY');
  assert.equal(await as('intruso@example.com', true, ...change), 'USER_NOT_ALLOWED');
  assert.equal(await as('ana@example.com', false, ...change), 'FORM_REQUIRED');
  assert.equal(await as('ana@example.com', true, ...change), 'ok');
  assert.equal(writes, 0, 'proponer no escribe');
  assert.ok(
    audit.some(x => x.status === 'USER_NOT_ALLOWED' && x.usuario === 'intruso@example.com'),
    'queda en el registro',
  );
  const img = makePng(1);
  const up = email =>
    fetch(`http://127.0.0.1:${port}/adjuntos`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'image/png',
        'X-OpenWebUI-User-Email': email,
        'X-OpenWebUI-Chat-Id': 'c',
      },
      body: img,
    }).then(r => r.status);
  assert.deepEqual(
    [await up('ana@example.com'), await up('luis@sistemas.example.com'), await up('intruso@example.com')],
    [200, 403, 403],
  );
  await h.close();
  await bs.close();
});
