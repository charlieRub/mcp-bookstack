// Token de BookStack por persona. El BookStack simulado aplica permisos por token, como el real: cada cuenta ve y edita lo suyo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {BookStackApi} from '../src/bookstack-api.mjs';
import {configWarnings, describeConfig, loadConfig, parseToken, validateConfig} from '../src/config.mjs';
import {AppError, jsonLine} from '../src/errors.mjs';
import {startHttpBearer} from '../src/http-bearer.mjs';
import {identityFrom, verifyUserJwt} from '../src/identity.mjs';
import {SectionIndex} from '../src/search-index.mjs';
import {readTokensFile, topLevelKeys} from '../src/tokens-file.mjs';
import {runTokens} from '../src/tokens-cli.mjs';
import {IndexViews, loadVisibility} from '../src/user-index.mjs';
import {UserSessions, UserTokensFile} from '../src/user-tokens.mjs';
import {ROOT, json, mockServer, spawnClient} from './helpers.mjs';
import {makePng} from './image-fixtures.mjs';

const BEARER = 'b'.repeat(40);
const COMMON = 'comun:secretocomun000';
const ANA = 'ana:secretodeana00000'; // edita los dos libros
const LUIS = 'luis:secretodeluis000'; // solo lee el libro 1
const SECRETS = [COMMON, ANA, LUIS].map(t => t.split(':')[1]);

/** Wiki con dos libros. La página 3 (libro 1, editor visual) incluye la 20, del libro 2. */
async function wiki({commonBooks = [1, 2]} = {}) {
  const accounts = {
    [COMMON]: {name: 'comun', read: commonBooks, write: commonBooks},
    [ANA]: {name: 'ana', read: [1, 2], write: [1, 2]},
    [LUIS]: {name: 'luis', read: [1], write: []},
  };
  const books = [
    {id: 1, name: 'Manual general', slug: 'general'},
    {id: 2, name: 'Nominas confidenciales', slug: 'nominas'},
  ];
  const chapters = [{id: 5, name: 'Despidos previstos', slug: 'despidos', book_id: 2}];
  const page = (id, book_id, name, markdown, extra = {}) => ({
    id,
    book_id,
    chapter_id: 0,
    name,
    slug: `p${id}`,
    markdown,
    html: '',
    raw_html: '',
    updated_at: '2026-12-01T00:00:00Z',
    revision_count: 1,
    tags: [],
    ...extra,
  });
  const pages = [
    page(1, 1, 'Impresoras', '# Impresoras\n\n## Reinicio\n\nEjecuta `systemctl restart cups-especial` y espera.\n'),
    page(2, 1, 'Enlaces', '# Enlaces\n\n## Ver\n\nMira «Zafiro salarial» y [esto](/link/20).\n'),
    page(3, 1, 'Resumen visual', '', {raw_html: '<h2>Resumen</h2><p>Texto propio del resumen.</p><p>{{@20}}</p>'}),
    page(20, 2, 'Zafiro salarial', '# Zafiro\n\n## Tabla\n\nEl plus zafiro. `systemctl restart cups-especial`\n', {
      chapter_id: 5,
    }),
  ];
  const calls = [];
  const gallery = []; // capturas: {id, path, page, book_id, data}
  const control = {reject: null}; // reject(cuenta, ruta) → [estado, cuerpo, cabeceras] para simular un fallo de BookStack
  const render = (p, account) =>
    p.raw_html.replace('{{@20}}', account.read.includes(2) ? 'El plus zafiro pegado de otra.' : '');
  const bs = await mockServer(async (req, res) => {
    const token = String(req.headers.authorization).replace(/^Token /, '');
    const account = accounts[token];
    const url = new URL(req.url, 'http://x');
    const route = url.pathname.replace('/api/', '');
    calls.push({account: account?.name, method: req.method, route});
    const rejected = control.reject?.(account?.name, route);
    if (rejected) {
      res.writeHead(rejected[0], {'Content-Type': 'application/json', ...rejected[2]});
      return res.end(JSON.stringify(rejected[1] ?? {}));
    }
    if (!account) return json(res, {error: {message: `No API token ${token}`}}, 401);
    const sees = x => account.read.includes(x.book_id ?? x.id);
    const list = items => {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const wanted = items.filter(x =>
        ['book_id', 'chapter_id', 'name'].every(k => {
          const v = url.searchParams.get(`filter[${k}]`);
          return v === null || String(x[k]) === v;
        }),
      );
      const count = Number(url.searchParams.get('count') ?? 100);
      return json(res, {data: wanted.slice(offset, offset + count), total: wanted.length});
    };
    let body = '';
    for await (const c of req) body += c;
    const [kind, id] = route.split('/');
    if (kind === 'search') {
      const words = url.searchParams
        .get('query')
        .replace(/\{.*?\}/g, '')
        .toLowerCase()
        .split(/\W+/)
        .filter(Boolean);
      return json(
        res,
        (data => ({data, total: data.length}))(
          pages
            .filter(p => sees(p) && words.some(w => `${p.name} ${p.markdown}`.toLowerCase().includes(w)))
            .map(p => ({id: p.id, name: p.name, book_id: p.book_id, type: 'page'})),
        ),
      );
    }
    if (kind === 'shelves') return list([]);
    if (kind === 'image-gallery') {
      const visible = gallery.filter(sees);
      const image = visible.find(x => x.id === Number(id));
      if (!id) {
        const path = url.searchParams.get('filter[path]');
        const data = visible.filter(x => x.path === path).map(({id, path}) => ({id, path, name: 'captura'}));
        return json(res, {data, total: data.length});
      }
      if (!image) return json(res, {}, 404);
      res.writeHead(200, {'Content-Type': 'image/png'});
      return res.end(image.data);
    }
    const items = {books, chapters, pages}[kind];
    if (req.method === 'POST' && kind === 'pages') {
      const data = JSON.parse(body);
      if (!account.write.includes(data.book_id)) return json(res, {}, 403);
      pages.push(page(100 + pages.length, data.book_id, data.name, data.markdown, {created_by: account.name}));
      return json(res, pages.at(-1));
    }
    if (!id) return list(items.filter(sees));
    const item = items.find(x => x.id === Number(id) && sees(x));
    if (!item) return json(res, {}, 404);
    if (req.method === 'PUT') {
      if (!account.write.includes(item.book_id)) return json(res, {}, 403);
      Object.assign(item, JSON.parse(body), {editor: account.name, revision_count: item.revision_count + 1});
      item.updated_at = new Date().toISOString();
    }
    if (route.endsWith('/export/markdown')) {
      res.writeHead(200, {'Content-Type': 'text/plain'});
      return res.end(item.markdown || render(item, account).replace(/<[^>]+>/g, '\n'));
    }
    return json(res, kind === 'pages' ? {...item, html: item.raw_html ? render(item, account) : ''} : item);
  });
  return {...bs, pages, calls, accounts, gallery, control};
}

const settings = (url, extra = {}) =>
  validateConfig({
    base_url: url,
    ...parseToken(COMMON),
    write_enabled: true,
    write_all: true,
    allow_user_token_header: true,
    ...extra,
  });

/** Servidor HTTP real y una forma corta de llamar como cada persona. */
async function serve(t, bs, extra) {
  const logs = [];
  const h = startHttpBearer(
    settings(bs.url, extra),
    {port: 0, bearer_token: BEARER, allowed_hosts: ['mcp.test', '127.0.0.1']},
    {audit: e => logs.push(e)},
  );
  await once(h.server, 'listening');
  const address = `127.0.0.1:${h.server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    await h.close();
    await bs.close();
  });
  const outputs = [];
  let message = 0;
  const call = async (headers, name, args = {}) => {
    const c = new Client({name: 'owui', version: '1'});
    clients.push(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://${address}/mcp`), {
        // La cabecera Host lleva el puerto, que aquí se conoce después de arrancar.
        fetch: (u, o) => fetchWithHost(u, o),
        requestInit: {
          headers: {
            Authorization: `Bearer ${BEARER}`,
            'X-OpenWebUI-Chat-Id': 'c1',
            'X-OpenWebUI-Message-Id': `m${++message}`,
            ...headers,
          },
        },
      }),
    );
    const r = await c.callTool({name, arguments: args});
    outputs.push({email: headers['X-OpenWebUI-User-Email'], text: JSON.stringify(r)});
    return r.structuredContent;
  };
  /** POST /adjuntos: [estado, mensaje de error o número]. */
  const attach = async headers => {
    const r = await fetchWithHost(`http://${address}/adjuntos`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BEARER}`,
        'Content-Type': 'image/png',
        'X-OpenWebUI-Chat-Id': 'c1',
        ...headers,
      },
      body: makePng(1),
    });
    const body = await r.json();
    return [r.status, body.error ?? body.n];
  };
  return {call, attach, logs, outputs, h};
}
/** fetch no deja fijar Host: se envía con http.request. */
async function fetchWithHost(url, options = {}) {
  const http = await import('node:http');
  const request = new Request(url, options);
  const body = Buffer.from(await request.arrayBuffer());
  return new Promise((resolve, reject) => {
    const q = http.request(
      url,
      {method: request.method, headers: {...Object.fromEntries(request.headers), host: 'mcp.test'}},
      async res => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        const empty = [202, 204].includes(res.statusCode);
        resolve(new Response(empty ? null : Buffer.concat(chunks), {status: res.statusCode, headers: res.headers}));
      },
    );
    q.on('error', reject);
    q.end(body);
  });
}
const as = (email, token) => ({'X-OpenWebUI-User-Email': email, ...(token ? {'X-BookStack-Token': token} : {})});
const ana = as('ana@example.com', ANA);
const luis = as('luis@example.com', LUIS);

function tokensFile(t, data, mode = 0o600) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tokens-'));
  t.after(() => fs.rmSync(dir, {recursive: true}));
  const file = path.join(dir, 'tokens.json');
  const write = (value, m = mode) => {
    fs.writeFileSync(file + '.tmp', typeof value === 'string' ? value : JSON.stringify(value));
    fs.chmodSync(file + '.tmp', m);
    fs.renameSync(file + '.tmp', file);
  };
  write(data);
  return {file, write};
}
/** Espera a que el índice común esté listo. */
async function indexed(logs) {
  for (let i = 0; i < 200 && !logs.some(e => e.event === 'index_refresh'); i++) await sleep(20);
  assert.ok(logs.some(e => e.event === 'index_refresh'));
}
const FOREIGN = /zafiro|nominas|confidenciales|despidos/i; // lo que solo está en el libro 2

test('Formato del token: solo <id>:<secreto> en ASCII imprimible y sin espacios', () => {
  assert.deepEqual(parseToken('abc:def'), {token_id: 'abc', token_secret: 'def'});
  for (const bad of ['', ':', 'abc', 'abc:', ':def', 'a:b:c', 'a b:c', 'a:b\n', 'á:b', 'a:b, c:d', null, 7, {}])
    assert.equal(parseToken(bad), null, JSON.stringify(bad));
  assert.equal(parseToken(`a:${'x'.repeat(1001)}`), null);
});

test('Configuración: el token común solo es opcional con BOOKSTACK_REQUIRE_USER_TOKEN y una vía para el personal', () => {
  const env = {BOOKSTACK_URL: 'https://wiki.test'};
  assert.throws(() => loadConfig(env), /BOOKSTACK_TOKEN_ID.*BOOKSTACK_TOKEN_SECRET/);
  assert.throws(() => loadConfig({...env, BOOKSTACK_ALLOW_USER_TOKEN_HEADER: 'true'}), /BOOKSTACK_TOKEN_ID/);
  assert.throws(() => loadConfig({...env, BOOKSTACK_REQUIRE_USER_TOKEN: 'true'}), /USER_TOKENS_FILE/);
  const c = loadConfig({...env, BOOKSTACK_REQUIRE_USER_TOKEN: 'true', BOOKSTACK_ALLOW_USER_TOKEN_HEADER: 'true'});
  assert.equal(c.token_id, undefined);
  const before = loadConfig({...env, BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'});
  assert.deepEqual([before.allow_user_token_header, before.require_user_token], [false, false]);
});

test('Aislamiento con índice: Luis no ve nada del libro 2 y Ana ve los dos', async t => {
  const bs = await wiki();
  const {call, logs, outputs} = await serve(t, bs);
  await indexed(logs);
  const search = async (who, query) => (await call(who, 'search', {query})).data;

  const deAna = await search(ana, 'plus zafiro');
  assert.match(deAna.busqueda, /secciones/, 'usa el índice');
  assert.ok(deAna.results.some(r => r.id === 20));

  const deLuis = await search(luis, 'reiniciar impresoras');
  assert.match(deLuis.busqueda, /secciones/, 'Luis también usa el índice');
  assert.deepEqual([...new Set(deLuis.results.map(r => r.book_id))], [1]);
  // Lo que Luis no ve no existe para él: ni resultados, ni cobertura parcial, ni erratas corregidas hacia esas palabras.
  const ajeno = await search(luis, 'plus');
  assert.deepEqual(ajeno.results, []);
  assert.equal(ajeno.cobertura?.estado ?? 'sin_documentar', 'sin_documentar');
  const errata = await search(luis, 'confidencialess');
  assert.equal(errata.corregido, undefined);
  assert.equal((await search(ana, 'confidencialess')).corregido[0].encontrado, 'confidenciales');
  // El texto que BookStack pega de la página 20 en la 3 estaba en el índice común, no en la vista de Luis.
  const resumen = await search(luis, 'texto propio del resumen');
  assert.equal(resumen.results[0].id, 3);
  assert.doesNotMatch(JSON.stringify([deLuis, resumen]), FOREIGN);

  const mapa = await call(luis, 'wiki_map', {topic: 'plus salarial'});
  assert.equal(mapa.ok, true);
  assert.doesNotMatch(JSON.stringify(mapa), FOREIGN);
  assert.equal(mapa.data.libros_sin_estante[0].paginas_sin_capitulo, 3, 'con los recuentos de su vista');
  assert.match(JSON.stringify(await call(ana, 'wiki_map', {topic: 'zafiro'})), /Zafiro salarial.*Nominas|Nominas/);

  for (const args of [{id: 20}, {ids: '20'}])
    assert.equal((await call(luis, 'read_page', args)).error.code, 'NOT_FOUND');
  assert.equal((await call(luis, 'read_container', {kind: 'book', id: 2})).error.code, 'NOT_FOUND');
  assert.deepEqual(
    (await call(luis, 'list_content', {kind: 'pages'})).data.items.map(x => x.id),
    [1, 2, 3],
  );
  const enlaces = await call(luis, 'read_page', {id: 2});
  assert.equal(enlaces.data.paginas_relacionadas, undefined, 'no se señala una página que no puede abrir');
  assert.equal((await call(ana, 'read_page', {id: 2})).data.paginas_relacionadas[0].nombre, 'Zafiro salarial');
  assert.doesNotMatch(JSON.stringify((await call(luis, 'read_page', {id: 3})).data), /zafiro/i);
  assert.equal((await call(ana, 'read_page', {id: 20})).ok, true);

  const deTodo = outputs.filter(o => o.email === 'luis@example.com').map(o => o.text);
  assert.ok(deTodo.length > 8);
  assert.doesNotMatch(deTodo.join('\n'), /Nominas|Despidos|pegado de otra/);
});

test('Escritura: BookStack aplica los permisos de cada cuenta, la revisión es suya y tambien_en no delata páginas ajenas', async t => {
  const bs = await wiki();
  const {call, logs} = await serve(t, bs);
  await indexed(logs);
  const change = {
    page_id: 1,
    operations: [
      {op: 'replace_text', find: 'systemctl restart cups-especial', replace: 'systemctl restart cups-nuevo'},
    ],
  };
  const deLuis = await call(luis, 'propose_page_update', change);
  assert.equal(deLuis.ok, true, JSON.stringify(deLuis.error));
  assert.equal(deLuis.data.tambien_en, undefined, 'la otra página con esa orden está en el libro 2');
  const apply = (who, change_id) => call(who, 'apply_change', {change_id, confirmed: true});
  const rechazo = await apply(luis, deLuis.data.change_id);
  assert.equal(rechazo.error.code, 'ACCESS_DENIED');
  assert.equal(rechazo.aplicado, false);
  assert.equal(bs.pages[0].revision_count, 1, 'no se ha escrito nada');
  assert.equal((await call(luis, 'propose_page_update', {...change, page_id: 20})).error.code, 'NOT_FOUND');

  const deAna = await call(ana, 'propose_page_update', change);
  assert.deepEqual(
    deAna.data.tambien_en.paginas.map(p => p.id),
    [20],
  );
  assert.equal((await apply(luis, deAna.data.change_id)).error.code, 'ACCESS_DENIED', 'la propuesta es de Ana');
  assert.equal((await apply(ana, deAna.data.change_id)).ok, true);
  assert.equal(bs.pages[0].editor, 'ana', 'la revisión queda a nombre de su cuenta');
  const libro2 = await call(ana, 'propose_page_update', {page_id: 20, operations: [{op: 'append', markdown: 'Más.'}]});
  assert.equal((await apply(ana, libro2.data.change_id)).ok, true);
  assert.ok(!bs.calls.some(c => c.method !== 'GET' && c.account === 'comun'), 'el token común no escribe');
});

test('Escritura: si el token cambia o se revoca entre proponer y aplicar, ACCESS_DENIED', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'ana@example.com': ANA});
  const {call} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
  const who = as('ana@example.com');
  const propose = async () =>
    (await call(who, 'propose_page_update', {page_id: 1, operations: [{op: 'append', markdown: 'Nota.'}]})).data
      .change_id;
  const apply = change_id => call(who, 'apply_change', {change_id, confirmed: true});

  const first = await propose();
  const nuevo = 'ana2:secretodeana22222';
  bs.accounts[nuevo] = bs.accounts[ANA];
  write({'ana@example.com': nuevo});
  assert.equal((await apply(first)).error.code, 'ACCESS_DENIED');

  const second = await propose();
  delete bs.accounts[nuevo]; // revocado en BookStack: responde 401
  const r = await apply(second);
  assert.equal(r.error.code, 'ACCESS_DENIED');
  assert.match(r.error.message, /revocado/);
  assert.equal(bs.pages[0].revision_count, 1);
});

test('Lo que guarda una persona no entra en el índice común si el token común no lo ve', async t => {
  const bs = await wiki({commonBooks: [1]});
  const {call, logs} = await serve(t, bs);
  await indexed(logs);
  // A Ana le faltan páginas en el índice común: busca con el buscador de BookStack y su token, sin perder nada.
  const r = await call(ana, 'search', {query: 'zafiro'});
  assert.ok(r.data.results.some(x => x.id === 20));
  const p = await call(ana, 'propose_new_page', {
    book_id: 2,
    name: 'Topacio reservado',
    markdown: '## Uno\n\nEl topacio es de Ana.',
  });
  assert.equal(p.ok, true, JSON.stringify(p.error));
  assert.equal((await call(ana, 'apply_change', {change_id: p.data.change_id, confirmed: true})).ok, true);
  await sleep(100);
  const comun = await call(as('eva@example.com'), 'search', {query: 'topacio reservado'});
  assert.deepEqual(comun.data.results, []);
  assert.ok((await call(ana, 'search', {query: 'topacio'})).data.results.length, 'Ana la encuentra en el acto');
});

test('Un permiso retirado deja de verse en la búsqueda cuando caduca la lista de páginas visibles', async t => {
  const bs = await wiki();
  const {call, logs} = await serve(t, bs);
  await indexed(logs);
  assert.ok((await call(ana, 'search', {query: 'plus'})).data.results.length);
  bs.accounts[ANA].read = [1];
  assert.equal((await call(ana, 'read_page', {id: 20})).error.code, 'NOT_FOUND', 'leer lo nota en el acto');
  const realNow = Date.now;
  t.after(() => (Date.now = realNow));
  Date.now = () => realNow() + 61_000;
  assert.deepEqual((await call(ana, 'search', {query: 'plus'})).data.results, []);
});

test('Cabecera: se ignora si no está activada; si lo está y no es válida, se rechaza sin usar el token común', async t => {
  const bs = await wiki();
  const off = await serve(t, bs, {allow_user_token_header: false, index_enabled: false});
  assert.equal((await off.call(luis, 'read_page', {id: 20})).ok, true, 'va con el token común, como hasta ahora');
  assert.deepEqual([...new Set(bs.calls.map(c => c.account))], ['comun']);

  const bs2 = await wiki();
  const on = await serve(t, bs2, {index_enabled: false});
  for (const bad of ['sinformato-SECRETO', 'a:b:c-SECRETO', 'con espacio:SECRETO']) {
    const r = await on.call(as('luis@example.com', bad), 'read_page', {id: 1});
    assert.equal(r.error.code, 'INVALID_USER_TOKEN');
    assert.doesNotMatch(JSON.stringify(r), /SECRETO/);
  }
  const revocado = await on.call(as('luis@example.com', 'x:revocado-SECRETO'), 'health');
  assert.equal(revocado.error.code, 'ACCESS_DENIED');
  assert.ok(!bs2.calls.some(c => c.account === 'comun'), 'ninguna cayó al token común');
  assert.equal((await on.call(as('eva@example.com'), 'read_page', {id: 20})).ok, true, 'sin cabecera, el común');
  assert.doesNotMatch(JSON.stringify([on.logs, on.outputs]), /SECRETO/);
});

test('Archivo: prioridad de la cabecera, correo sin distinguir mayúsculas y token común para los demás', async t => {
  const bs = await wiki();
  const {file} = tokensFile(t, {
    'Luis@Example.com': LUIS,
    'ana@example.com': {token_id: 'ana', token_secret: 'secretodeana00000'},
  });
  const {call, logs} = await serve(t, bs, {user_tokens_file: file, require_user_token: false, index_enabled: false});
  const account = async who => {
    bs.calls.length = 0;
    assert.equal((await call(who, 'health')).ok, true);
    return bs.calls[0].account;
  };
  assert.equal(await account(as('LUIS@example.com')), 'luis');
  assert.equal(await account(as('ana@example.com')), 'ana');
  assert.equal(await account(as('luis@example.com', ANA)), 'ana', 'la cabecera gana');
  assert.equal(await account(as('eva@example.com')), 'comun');
  assert.deepEqual(
    logs.filter(e => e.tool === 'health').map(e => e.token_personal),
    ['archivo', 'archivo', 'cabecera', undefined],
  );
});

test('Modo estricto sin token común: sin índice, y quien no tiene token recibe USER_TOKEN_REQUIRED', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'luis@example.com': LUIS});
  const {call, logs} = await serve(t, bs, {
    user_tokens_file: file,
    require_user_token: true,
    token_id: undefined,
    token_secret: undefined,
  });
  for (const [name, args] of [
    ['search', {query: 'x'}],
    ['read_page', {id: 1}],
    ['wiki_map', {}],
    ['health', {}],
    ['report_missing_doc', {tema: 'algo'}],
    ['propose_page_update', {page_id: 1, operations: [{op: 'append', markdown: 'x'}]}],
  ])
    for (const who of [as('ana@example.com'), {}])
      assert.equal((await call(who, name, args)).error.code, 'USER_TOKEN_REQUIRED', name);
  assert.equal(bs.calls.length, 0, 'nada llega a BookStack');

  const r = await call(as('luis@example.com'), 'search', {query: 'impresoras zafiro'});
  assert.deepEqual(
    r.data.results.map(x => x.id).filter(id => id === 20),
    [],
  );
  assert.ok(r.data.results.length);
  const mapa = await call(as('luis@example.com'), 'wiki_map', {});
  assert.doesNotMatch(JSON.stringify(mapa), FOREIGN);
  assert.ok(!logs.some(e => /^index_/.test(e.event)));

  // Alta y baja sin reiniciar.
  write({'ana@example.com': ANA});
  assert.equal((await call(as('ana@example.com'), 'read_page', {id: 20})).ok, true);
  assert.equal((await call(as('luis@example.com'), 'read_page', {id: 1})).error.code, 'USER_TOKEN_REQUIRED');
});

test('Archivo: permisos 600 obligatorios, y uno estropeado rechaza en vez de usar el token común', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'luis@example.com': LUIS}, 0o644);
  assert.throws(() => new UserTokensFile(file), /demasiado abiertos \(644\).*permisos 600/);
  assert.throws(
    () => startHttpBearer(settings(bs.url, {user_tokens_file: file}), {bearer_token: BEARER, allowed_hosts: ['x']}),
    /permisos 600/,
  );
  write({'luis@example.com': LUIS}, 0o600);
  const {call, logs} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
  const who = as('luis@example.com');
  assert.equal((await call(who, 'health')).ok, true);
  for (const damage of [
    () => fs.chmodSync(file, 0o640), // solo cambian los permisos, no el mtime
    () => write('{"luis@example.com": "luis:secreto', 0o600),
    () => write({'luis@example.com': 'sin-formato-secretodeluis000'}, 0o600),
    () => write({'luis@example.com': {}}, 0o600),
    () => write({'luis@example.com': LUIS, 'LUIS@example.com': ANA}, 0o600),
    () => fs.rmSync(file),
  ]) {
    damage();
    assert.equal((await call(who, 'health')).error.code, 'USER_TOKENS_UNAVAILABLE', String(damage));
  }
  assert.ok(logs.some(e => e.event === 'user_tokens_error'));
  assert.doesNotMatch(JSON.stringify(logs), /secretode/);
  write({'luis@example.com': LUIS}, 0o600);
  assert.equal((await call(who, 'health')).ok, true, 'corregido, vuelve solo');
  assert.ok(!bs.calls.some(c => c.account === 'comun'));
});

/** Índice común ya construido sobre la wiki simulada, y las vistas que salen de él. */
async function views(bs, extra) {
  const api = new BookStackApi(settings(bs.url));
  const index = new SectionIndex(api, settings(bs.url, extra));
  await index.refresh();
  const of = async token => new IndexViews(index).for(await loadVisibility(api.withToken(parseToken(token)), 5000));
  return {api, index, of};
}

test('Vista: página visible en un libro que la persona no ve, sin el nombre del libro ni del capítulo', async t => {
  const bs = await wiki();
  const {api, index} = await views(bs);
  t.after(async () => (await api.close(), await bs.close()));
  const visibility = {pages: [1, 20], books: new Map([[1, 'Manual general']]), chapters: new Map(), key: 'x'};
  const view = new IndexViews(index).for(visibility);
  const [hit] = (await view.search('plus zafiro')).results;
  assert.deepEqual([hit.id, hit.p.book, hit.p.chapter], [20, '', '']);
  for (const q of ['confidenciales', 'despidos']) {
    assert.deepEqual((await view.search(q)).results, [], q);
    assert.equal(view.vocabulary.has(q), false, q);
    assert.ok((await index.search(q)).results.length, 'el índice común no se ha tocado');
  }
});

test('Vista completa: mismos resultados que el índice común, también tras cambiar y quitar páginas', async t => {
  const bs = await wiki();
  bs.pages.splice(2, 1); // sin inclusiones, no hay ninguna diferencia
  const {api, index} = await views(bs);
  t.after(async () => (await api.close(), await bs.close()));
  const all = new IndexViews(index);
  const visibility = () => loadVisibility(api.withToken(parseToken(ANA)), 5000);
  const same = async () => {
    const view = all.for(await visibility());
    for (const q of ['reiniciar impresoras', 'plus zafiro', 'confidencialess', 'cups-especial', 'kubernetes']) {
      const [a, b] = [await view.search(q), await index.search(q)];
      const short = r => [r.results.map(x => [x.id, x.c.head]), r.corrected, r.uncoveredTerms, r.absentWords];
      assert.deepEqual(short(a), short(b), q);
    }
    assert.deepEqual([...view.vocabulary].sort(), [...index.vocabulary].sort());
  };
  await same();
  const first = [...all.views.values()][0].view;
  Object.assign(bs.pages[0], {
    markdown: '# Impresoras\n\n## Kubernetes\n\nPlus.\n',
    updated_at: '2026-12-02T00:00:00Z',
  });
  await index.refresh();
  await same();
  assert.equal(all.for(await visibility()), first, 'la vista se pone al día, no se rehace');
  bs.pages.splice(0, 1);
  await index.refresh();
  await same();
});

test('Vista con embeddings: la sección sin inclusiones tiene su propio vector y la búsqueda sigue siendo semántica', async t => {
  const bs = await wiki();
  const inputs = [];
  const emb = await mockServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const {input} = JSON.parse(body);
    inputs.push(...input);
    json(res, {data: input.map((x, index) => ({index, embedding: [x.length, 1]}))});
  });
  const {api, of} = await views(bs, {embed_url: `${emb.url}/v1/embeddings`, embed_model: 'm'});
  t.after(async () => (await api.close(), await bs.close(), await emb.close()));
  const r = await (await of(LUIS)).search('texto propio');
  assert.equal(r.semantic, true);
  assert.ok(inputs.some(x => /Texto propio/.test(x) && !/pegado/.test(x)));
  assert.doesNotMatch(r.results.map(x => x.c.body).join(), /pegado/);
});

test('Sesiones: la misma cuenta se reutiliza, hay un máximo y caducan', () => {
  let now = 0;
  const api = {withToken: token => ({token, personal: true})};
  const users = new UserSessions(settings('https://wiki.test'), {api, now: () => now});
  const a = users.resolve('a:1').session;
  assert.equal(users.resolve('a:1').session, a);
  assert.notEqual(users.resolve('a:2').session, a, 'otro secreto es otra sesión');
  for (let i = 0; i < 200; i++) users.resolve(`u${i}:s`);
  assert.equal(users.sessions.size, 128);
  assert.ok(![...users.sessions.keys()].some(k => k.includes(':')), 'la clave es una huella');
  now += 16 * 60_000;
  users.resolve('b:1');
  assert.equal(users.sessions.size, 1);
});

test('El token no aparece en respuestas ni registros, y jsonLine lo tacha si alguien lo escribiera', async t => {
  const bs = await wiki();
  const written = [];
  const original = process.stderr.write;
  t.after(() => (process.stderr.write = original));
  process.stderr.write = (chunk, ...rest) => (
    written.push(String(chunk)),
    original.call(process.stderr, chunk, ...rest)
  );
  const {call, logs, outputs} = await serve(t, bs);
  await indexed(logs);
  await call(luis, 'search', {query: 'impresoras'});
  await call(luis, 'read_page', {id: 20});
  await call(as('x@example.com', 'x:secretodesconocido'), 'health');
  bs.server.closeAllConnections();
  bs.server.close();
  assert.equal((await call(luis, 'health')).ok, false);
  const all = JSON.stringify([logs, outputs, written]);
  for (const s of [...SECRETS, 'secretodesconocido', BEARER]) assert.ok(!all.includes(s), s);

  for (const entry of [
    {headers: {'X-BookStack-Token': LUIS}},
    {message: `x-bookstack-token: ${LUIS}`},
    {raw: JSON.stringify({'x-bookstack-token': LUIS})},
    {authorization: `Token ${LUIS}`},
    {list: ['X-BookStack-Token', LUIS]},
  ])
    assert.doesNotMatch(jsonLine(entry), /secretodeluis/, JSON.stringify(Object.keys(entry)));
  const normal = {message: 'El token personal de esta persona: revocado', reason: 'Token Bearer ausente o incorrecto.'};
  assert.deepEqual(JSON.parse(jsonLine(normal)), normal);
});

test('stdio: exigir token personal no tiene sentido sin cabeceras y no arranca', async () => {
  await assert.rejects(
    spawnClient('http://127.0.0.1:9', {
      env: {BOOKSTACK_REQUIRE_USER_TOKEN: 'true', BOOKSTACK_ALLOW_USER_TOKEN_HEADER: 'true'},
    }),
  );
});

// ------------------------------------------------------------------ 0.7.1

test('Modo estricto: con archivo de tokens se activa solo, y apagarlo a propósito avisa al arrancar', () => {
  const env = {BOOKSTACK_URL: 'https://wiki.test', BOOKSTACK_USER_TOKENS_FILE: '/data/user-tokens.json'};
  const common = {BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'};
  const strict = loadConfig(env); // y entonces el token común sobra
  assert.equal(strict.require_user_token, true);
  assert.equal(loadConfig({...env, ...common, BOOKSTACK_REQUIRE_USER_TOKEN: ''}).require_user_token, true);
  assert.deepEqual(configWarnings(strict), []);

  const loose = loadConfig({...env, ...common, BOOKSTACK_REQUIRE_USER_TOKEN: 'false'});
  assert.equal(loose.require_user_token, false);
  assert.equal(configWarnings(loose).length, 1);
  assert.match(configWarnings(loose)[0], /quien no esté en el archivo .* usará el token común/);
  assert.throws(() => loadConfig({...env, BOOKSTACK_REQUIRE_USER_TOKEN: 'false'}), /BOOKSTACK_TOKEN_ID/);

  const header = loadConfig({...env, BOOKSTACK_ALLOW_USER_TOKEN_HEADER: 'true'});
  assert.match(configWarnings(header)[0], /Cabecera y archivo/);
  // Sin archivo, nada cambia.
  assert.equal(loadConfig({BOOKSTACK_URL: 'https://wiki.test', ...common}).require_user_token, false);
});

test('Modo estricto por defecto: quitar a alguien del archivo le corta el acceso en vez de darle el token común', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'luis@example.com': LUIS, 'ana@example.com': ANA});
  const {call} = await serve(t, bs, {
    user_tokens_file: file,
    allow_user_token_header: false,
    index_enabled: false,
    user_token_help: 'Pide tu alta al equipo de IT',
  });
  const who = as('luis@example.com');
  assert.equal((await call(who, 'read_page', {id: 1})).ok, true);
  write({'ana@example.com': ANA});
  for (const person of [who, as('nueva@example.com'), {}]) {
    const r = await call(person, 'read_page', {id: 20});
    assert.equal(r.error.code, 'USER_TOKEN_REQUIRED');
    assert.match(r.error.message, /Para conseguirlo: Pide tu alta al equipo de IT\. Díselo/);
  }
  assert.ok(!bs.calls.some(c => c.account === 'comun'));
});

test('Cabecera X-BookStack-Token vacía: cuenta como ausente, y en modo estricto no entra', async t => {
  const bs = await wiki();
  const {call} = await serve(t, bs, {require_user_token: true, index_enabled: false});
  for (const empty of ['', '   ']) {
    const r = await call({...as('ana@example.com'), 'X-BookStack-Token': empty}, 'read_page', {id: 1});
    assert.equal(r.error.code, 'USER_TOKEN_REQUIRED', JSON.stringify(empty));
    assert.doesNotMatch(r.error.message, /Para conseguirlo/, 'sin BOOKSTACK_USER_TOKEN_HELP no se añade nada');
  }
  assert.equal(bs.calls.length, 0);
});

test('Archivo: cada fallo dice qué arreglar, en el error de arranque y en el registro', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'luis@example.com': LUIS});
  const {call, logs} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
  const cases = [
    ['JSON', /no es JSON válido \(línea 2\)/, () => write(`{\n  "luis@example.com": "${LUIS}" "x"\n}`)],
    ['FORMAT', /debe ser un objeto JSON/, () => write([LUIS])],
    ['ENTRY', /la entrada 2 no es válida/, () => write({'luis@example.com': LUIS, [ANA]: 'ana@example.com'})],
    // Idénticos: JSON.parse se quedaría con el último sin decir nada.
    ['ENTRY', /la entrada 2 repite/, () => write(`{"luis@example.com": "${LUIS}", "luis@example.com": "${ANA}"}`)],
    ['PERMISSIONS', /demasiado abiertos \(640\)/, () => write({'luis@example.com': LUIS}, 0o640)],
    ['ENOENT', /el archivo no existe/, () => fs.rmSync(file)],
  ];
  for (const [reason, message, damage] of cases) {
    damage();
    assert.throws(() => new UserTokensFile(file), {code: 'CONFIG', reason, message}, reason);
    const r = await call(as('luis@example.com'), 'health');
    assert.equal(r.error.code, 'USER_TOKENS_UNAVAILABLE');
    const entry = logs.findLast(e => e.event === 'user_tokens_error');
    assert.equal(entry.motivo, reason);
    assert.match(entry.message, message);
  }
  assert.doesNotMatch(JSON.stringify(logs), /secretode/);
});

test('Claves del JSON: se ven todas, también repetidas, escapadas y sin confundirlas con valores', () => {
  const text = '{"a": "b", "a": {"a": 1, "c": ["d", {"e": 2}]}, "\\u0061": "{\\"x\\": 1, ", "z\\"": null}';
  JSON.parse(text);
  assert.deepEqual(topLevelKeys(text), ['a', 'a', 'a', 'z"']);
  assert.deepEqual(topLevelKeys('{}'), []);
});

test('--config avisa si el archivo de tokens no existe, sin dejar de mostrar la configuración', async t => {
  const {file} = tokensFile(t, {});
  const env = {BOOKSTACK_URL: 'https://wiki.test', MCP_USER_JWT_SECRET: JWT_SECRET};
  const missing = await cli(['--config'], {env: {...env, BOOKSTACK_USER_TOKENS_FILE: `${file}.no`}});
  assert.equal(missing.code, 0);
  assert.match(missing.err, /config_warning.*el archivo no existe/);
  const shown = JSON.parse(missing.out)['Token de BookStack por persona (opcional)'];
  assert.deepEqual(shown.require_user_token, {valor: true, por_defecto: false});
  assert.doesNotMatch(missing.out + missing.err, new RegExp(JWT_SECRET));
  const fine = await cli(['--config'], {env: {...env, BOOKSTACK_USER_TOKENS_FILE: file}});
  assert.equal(fine.err, '');
});

/** Ejecuta src/cli.mjs como lo haría una persona. */
async function cli(args, {env = {}, input = ''} = {}) {
  const child = spawn(process.execPath, [ROOT + 'src/cli.mjs', ...args], {env: {PATH: process.env.PATH, ...env}});
  const read = async stream => {
    let text = '';
    for await (const c of stream) text += c;
    return text;
  };
  child.stdin.on('error', () => {}); // puede terminar sin leer la entrada
  child.stdin.end(input);
  const [out, err, [code]] = await Promise.all([read(child.stdout), read(child.stderr), once(child, 'close')]);
  return {code, out, err};
}
/** Lo mismo que cli(['tokens', …]) sin abrir otro proceso: medio segundo menos por orden. */
async function tokensHere(args, {env = {}, input = ''} = {}) {
  const r = {out: '', err: ''};
  const to = k => new Writable({write: (c, _e, done) => ((r[k] += c), done())});
  const stdin = new PassThrough();
  stdin.end(input);
  return {code: await runTokens(args, {env, stdin, stdout: to('out'), stderr: to('err')}), ...r};
}
/** Carpeta para el archivo de tokens y la orden «tokens» contra un BookStack simulado. */
async function admin(t, {files, run = tokensHere} = {}) {
  const bs = await wiki();
  const {file} = tokensFile(t, files ?? {});
  if (!files) fs.rmSync(file);
  t.after(() => bs.close());
  const all = [];
  const tokens = async (args, options = {}) => {
    const env = {BOOKSTACK_URL: bs.url, BOOKSTACK_USER_TOKENS_FILE: file, BOOKSTACK_MAX_RETRIES: '0', ...options.env};
    const r = await run(args, {...options, env});
    all.push(r.out, r.err);
    return r;
  };
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const mode = () => (fs.statSync(file).mode & 0o777).toString(8);
  const leftovers = () => fs.readdirSync(path.dirname(file)).filter(f => f !== path.basename(file));
  return {bs, file, tokens, saved, mode, leftovers, all};
}

test('CLI tokens: alta, cambio, lista y baja, con el archivo siempre en 600 y sin enseñar ningún secreto', async t => {
  const run = (args, options) => cli(['tokens', ...args], options);
  const {bs, file, tokens, saved, mode, leftovers, all} = await admin(t, {run});
  const alta = await tokens(['set', 'Ana@Example.com', '--token', ANA]);
  assert.equal(alta.code, 0, alta.err);
  assert.match(alta.out, /^Alta hecha: ana@example\.com \(ana…; ve 2 libros\)\.$/m);
  assert.deepEqual([saved(), mode(), leftovers()], [{'ana@example.com': ANA}, '600', []]);
  assert.deepEqual([...new Set(bs.calls.map(c => `${c.account} ${c.method} ${c.route}`))], ['ana GET books']);

  // Por la entrada: solo cuenta la primera línea, y con mayúsculas es la misma persona.
  assert.equal((await tokens(['set', 'luis@example.com'], {input: `${ANA}\r\notra línea\n`})).code, 0);
  const cambio = await tokens(['set', 'LUIS@EXAMPLE.COM'], {input: LUIS});
  assert.match(cambio.out, /^Token cambiado: luis@example\.com \(luis…; ve 1 libro\)/);
  assert.deepEqual(saved(), {'ana@example.com': ANA, 'luis@example.com': LUIS});

  // Lo que escribe la orden es lo que lee el servidor, sin reiniciar.
  const server = new UserTokensFile(file);
  assert.deepEqual(server.find('luis@example.com'), parseToken(LUIS));
  const lista = await tokens(['list']);
  assert.match(lista.out, /^correo +\| token_id *\nana@example\.com +\| ana… *\nluis@example\.com +\| luis…/);

  assert.equal((await tokens(['remove', 'Luis@Example.com'])).code, 0);
  assert.equal(server.find('luis@example.com'), undefined);
  assert.deepEqual([saved(), mode(), leftovers()], [{'ana@example.com': ANA}, '600', []]);
  const otra = await tokens(['remove', 'luis@example.com']);
  assert.deepEqual([otra.code, otra.out], [1, '']);
  assert.match(otra.err, /no está en el archivo/);
  for (const s of SECRETS) assert.ok(!all.join('').includes(s), s);
});

test('CLI tokens set: lo que no vale no se guarda, y ningún error repite lo tecleado', async t => {
  const {bs, tokens, saved, all} = await admin(t, {files: {'ana@example.com': ANA}});
  const before = saved();
  const EXPIRED = {error: {message: 'The authorization token used has expired', code: 403}};
  const NO_API = {error: {message: 'The owner of the used API token does not have permission to make API calls'}};
  for (const [args, message, reject] of [
    [['set', 'x@example.com', '--token', 'sinformato-SECRETO'], /no tiene la forma <id>:<secreto>/],
    [['set', 'x@example.com', '--token', 'a:b:c-SECRETO'], /no tiene la forma/],
    [['set', 'x@example.com'], /no tiene la forma/], // entrada vacía
    [['set', 'x:SECRETO'], /correo no es válido/],
    [['set', 'x@example.com', 'x:SECRETO'], /necesita un correo y nada más/],
    [['set', 'x@example.com', '--tokem=x:SECRETO'], /Opciones no válidas/],
    [['set', 'x@example.com', '--token', 'x:revocado-SECRETO'], /REVOCADO/],
    [['set', 'x@example.com', '--token', LUIS], /CADUCADO/, () => [403, EXPIRED]],
    [['set', 'x@example.com', '--token', LUIS], /SIN_PERMISO_API/, () => [403, NO_API]],
    [['set', 'x@example.com', '--token', LUIS], /ERROR.*--no-verify/, () => [500]],
    [['otra-SECRETO'], /Orden desconocida/],
  ]) {
    bs.control.reject = reject;
    const r = await tokens(args);
    assert.deepEqual([r.code, r.out], [1, ''], args.join(' '));
    assert.match(r.err, message);
    assert.deepEqual(saved(), before, 'el archivo no cambia');
  }
  assert.doesNotMatch(all.join(''), /SECRETO|secretode/);
  // Sin comprobarlo: ni se conecta ni necesita saber dónde está BookStack.
  bs.calls.length = 0;
  const directo = await tokens(['set', 'x@example.com', '--no-verify', '--token', LUIS], {env: {BOOKSTACK_URL: ''}});
  assert.match(directo.out, /Alta hecha.*sin probar/);
  assert.deepEqual([bs.calls.length, saved()['x@example.com']], [0, LUIS]);
});

test('CLI tokens: correos repetidos, JSON roto y permisos abiertos', async t => {
  const {file, tokens, saved, mode, all} = await admin(t, {files: {}});
  const put = (text, m = 0o600) => (fs.writeFileSync(file, text), fs.chmodSync(file, m));
  const repeated = `{"ana@example.com": "${ANA}", "ana@example.com": "${LUIS}", "eva@example.com": "${LUIS}"}`;
  for (const text of [repeated, repeated.replace('"ana@', '"ANA@')]) {
    put(text);
    for (const args of [
      ['set', 'eva@example.com', '--token', ANA],
      ['remove', 'eva@example.com'],
    ]) {
      const r = await tokens(args);
      assert.equal(r.code, 1);
      assert.match(r.err, /repite el correo ana@example\.com/);
      assert.equal(fs.readFileSync(file, 'utf8'), text, 'no se pierde ninguna de las dos');
    }
    const check = await tokens(['check']);
    assert.equal(check.code, 1);
    assert.equal(check.out.match(/ana@example\.com +\| ERROR/gi).length, 2);
    assert.match(check.out, /eva@example\.com +\| OK +\| 1/);
  }
  assert.equal((await tokens(['remove', 'ana@example.com'])).code, 0, 'quitarlo resuelve la duda');
  assert.deepEqual(saved(), {'eva@example.com': LUIS});

  put(`{"ana@example.com": "${ANA}"`);
  for (const args of [['check'], ['list'], ['remove', 'ana@example.com'], ['set', 'eva@example.com', '--token', ANA]]) {
    const r = await tokens(args);
    assert.equal(r.code, 1);
    assert.match(r.err, /no es JSON válido/);
  }
  put(JSON.stringify({'ana@example.com': ANA}), 0o644);
  const abierto = await tokens(['check']);
  assert.equal(abierto.code, 1);
  assert.match(abierto.out, /ana@example\.com \| OK/);
  assert.match(abierto.err, /permisos 644/);
  const arreglado = await tokens(['set', 'luis@example.com', '--token', LUIS]);
  assert.match(arreglado.err, /tenía permisos 644; ahora son 600/);
  assert.equal(mode(), '600');
  fs.rmSync(file);
  assert.match((await tokens(['check'])).err, /el archivo no existe/);
  for (const s of SECRETS) assert.ok(!all.join('').includes(s), s);
});

test('CLI tokens check: tabla con el estado de cada token, y código de salida 0 solo si todos valen', async t => {
  const {bs, file, tokens, all} = await admin(t, {files: {'ana@example.com': ANA, 'luis@example.com': LUIS}});
  const bien = await tokens(['check', '--file', file], {env: {BOOKSTACK_USER_TOKENS_FILE: ''}});
  assert.deepEqual([bien.code, bien.err], [0, '']);
  assert.equal(
    bien.out,
    [
      'correo           | estado | libros_visibles',
      'ana@example.com  | OK     | 2              ',
      'luis@example.com | OK     | 1              ',
      '',
    ].join('\n'),
  );

  for (const name of ['caduca', 'sinapi', 'raro']) bs.accounts[`${name}:claveprivada2`] = {name, read: [], write: []};
  bs.control.reject = name =>
    ({
      caduca: [403, {error: {message: 'El token de autorización usado ha caducado'}}],
      sinapi: [403, {error: {message: 'El propietario del token API usado no tiene permiso para hacer llamadas API'}}],
      raro: [500, {error: {message: 'claveprivada2'}}],
    })[name];
  fs.writeFileSync(
    file,
    JSON.stringify({
      'ana@example.com': ANA,
      'revocado@example.com': 'viejo:claveprivada1',
      'caduca@example.com': 'caduca:claveprivada2',
      'sinapi@example.com': {token_id: 'sinapi', token_secret: 'claveprivada2'},
      'raro@example.com': 'raro:claveprivada2',
      'mal@example.com': 'claveprivada',
      'clave:claveprivada3': 'cambiado@example.com', // correo y token en el sitio del otro
    }),
  );
  const mal = await tokens(['check']);
  assert.equal(mal.code, 1);
  const states = Object.fromEntries(
    mal.out
      .trim()
      .split('\n')
      .map(l => l.split('|').map(x => x.trim()))
      .map(([email, state, books]) => [email, `${state} ${books}`]),
  );
  assert.deepEqual(states, {
    correo: 'estado libros_visibles',
    'ana@example.com': 'OK 2',
    'revocado@example.com': 'REVOCADO —',
    'caduca@example.com': 'CADUCADO —',
    'sinapi@example.com': 'SIN_PERMISO_API —',
    'raro@example.com': 'ERROR —',
    'mal@example.com': 'ERROR —',
    '(entrada 7)': 'ERROR —',
  });
  assert.match((await tokens(['list'])).out, /\(entrada 7\) +\| \(no válido\)/);
  assert.doesNotMatch(all.join(''), /claveprivada|secretode/);
  assert.ok(!bs.calls.some(c => c.method !== 'GET'));
});

test('CLI tokens check: más personas que plazas en la cola de BookStack no da falsos errores', async t => {
  const people = Array.from({length: 40}, (_, i) => `p${i}`);
  const files = Object.fromEntries(people.map(p => [`${p}@example.com`, `${p}:secretode${p}`]));
  const {bs, tokens} = await admin(t, {files});
  for (const p of people) bs.accounts[`${p}:secretode${p}`] = {name: p, read: [1], write: []};
  const r = await tokens(['check'], {env: {BOOKSTACK_MAX_QUEUE: '0', BOOKSTACK_CONCURRENCY: '2'}});
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.match(/\| OK/g).length, 40);
});

test('CLI tokens set en una terminal: pide el token sin mostrarlo, y Ctrl+C no guarda nada', async t => {
  const {file} = tokensFile(t, {});
  const run = async keys => {
    let shown = '';
    const screen = new Writable({write: (c, _e, done) => ((shown += c), done())});
    const raw = [];
    const stdin = Object.assign(new PassThrough(), {isTTY: true, setRawMode: on => raw.push(on)});
    const done = runTokens(['set', 'ana@example.com', '--no-verify'], {
      env: {BOOKSTACK_USER_TOKENS_FILE: file},
      stdin,
      stdout: screen,
      stderr: screen,
    });
    stdin.write(keys);
    const code = await done;
    assert.deepEqual(raw, [true, false], 'la terminal no repite las teclas, y se deja como estaba');
    return {code, shown};
  };
  const cancelado = await run('ana:secr\x03');
  assert.equal(cancelado.code, 1);
  assert.match(cancelado.shown, /Cancelado/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  const hecho = await run(`${ANA}\r`);
  assert.equal(hecho.code, 0, hecho.shown);
  assert.match(hecho.shown, /no se muestra.*\nAlta hecha: ana@example\.com/);
  assert.doesNotMatch(cancelado.shown + hecho.shown, /secr[^e]|secretode/);
});

test('Sustituir el archivo: si falla o alguien lo ha cambiado, queda el anterior y ningún temporal', async t => {
  const {replaceTokensFile} = await import('../src/tokens-file.mjs');
  const {file, write} = tokensFile(t, {'ana@example.com': ANA});
  const dir = path.dirname(file);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const seen = readTokensFile(file);
  write({'luis@example.com': LUIS}); // otra persona, entretanto
  assert.throws(() => replaceTokensFile(file, {}, seen), {reason: 'CONFLICT'});
  assert.throws(() => replaceTokensFile(file, {}, null), {reason: 'CONFLICT'}, 'apareció mientras se creaba');
  const original = fs.renameSync;
  t.after(() => (fs.renameSync = original));
  fs.renameSync = () => {
    throw Object.assign(new Error(LUIS), {code: 'EBUSY'});
  };
  assert.throws(() => replaceTokensFile(file, {}, readTokensFile(file)), {
    reason: 'BUSY',
    message: /monta su carpeta/,
  });
  fs.renameSync = original;
  assert.deepEqual([read(), fs.readdirSync(dir)], [{'luis@example.com': LUIS}, [path.basename(file)]]);
  assert.throws(() => replaceTokensFile(path.join(dir, 'no', 'x.json'), {}, null), {reason: 'ENOENT'});

  // Un enlace sigue siendo un enlace: se cambia el archivo al que apunta.
  const link = path.join(dir, 'enlace.json');
  fs.symlinkSync(file, link);
  replaceTokensFile(link, {'ana@example.com': ANA}, readTokensFile(link));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(read(), {'ana@example.com': ANA});
});

const JWT_SECRET = 'j'.repeat(40);
const b64 = x => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
/** JWT como el de Open WebUI 0.14.3; claims y header cambian lo que se quiera probar. */
function jwt(claims = {}, {secret = JWT_SECRET, header = {}, hash = 'sha256'} = {}) {
  const now = Math.floor(Date.now() / 1000);
  const user = {sub: 'u1', email: 'ana@example.com', name: 'Ana Pérez', role: 'user'};
  const signed = [
    b64({alg: 'HS256', typ: 'JWT', ...header}),
    b64({...user, iss: 'open-webui', iat: now, exp: now + 300, ...claims}),
  ].join('.');
  return `${signed}.${createHmac(hash, secret).update(signed).digest('base64url')}`;
}
const at = seconds => Math.floor(Date.now() / 1000) + seconds;
/** JWT que no valen, y el motivo que se anota. */
const BAD_JWTS = {
  ausente: [undefined, /falta la cabecera/],
  'sin formato': ['no-es-un-jwt', /formato/],
  caducado: [() => jwt({exp: at(-1)}), /ha caducado/],
  'sin caducidad': [() => jwt({exp: undefined}), /cuándo caduca/],
  'caducidad que no es un número': [() => jwt({exp: '9999999999'}), /cuándo caduca/],
  'alg none': [() => jwt({}, {header: {alg: 'none'}}).replace(/[^.]+$/, ''), /HS256/],
  'alg none con firma': [() => jwt({}, {header: {alg: 'none'}}), /HS256/],
  HS512: [() => jwt({}, {header: {alg: 'HS512'}, hash: 'sha512'}), /HS256/],
  'alg en minúsculas': [() => jwt({}, {header: {alg: 'hs256'}}), /HS256/],
  'extensión obligatoria': [() => jwt({}, {header: {crit: ['x']}}), /HS256/],
  'firmado con otro secreto': [() => jwt({}, {secret: 'x'.repeat(40)}), /firma/],
  'sin firma': [() => jwt().replace(/[^.]+$/, ''), /firma/],
  'firma de otro contenido': [
    () => [jwt().split('.')[0], jwt({email: 'luis@example.com'}).split('.')[1], jwt().split('.')[2]].join('.'),
    /firma/,
  ],
  'otro emisor': [() => jwt({iss: 'otro'}), /emisor/],
  'sin emisor': [() => jwt({iss: undefined}), /emisor/],
  'emitido en el futuro': [() => jwt({iat: at(3600), exp: at(7200)}), /fecha futura/],
  'aún no vale': [() => jwt({nbf: at(3600), exp: at(7200)}), /fecha futura/],
  'sin correo': [() => jwt({email: undefined}), /correo/],
  'correo que no lo es': [() => jwt({email: 'ana'}), /correo/],
  'dos JWT': [() => `${jwt()}, ${jwt()}`, /formato/],
};

test('JWT de Open WebUI: solo vale HS256, firmado con el secreto, de open-webui y vigente', () => {
  assert.deepEqual(verifyUserJwt(jwt({email: 'Ana@Example.com'}), JWT_SECRET), {
    email: 'ana@example.com',
    name: 'Ana Pérez',
  });
  assert.equal(verifyUserJwt(jwt({iat: at(30), nbf: at(30)}), JWT_SECRET).email, 'ana@example.com', 'relojes');
  for (const [name, [token, reason]] of Object.entries(BAD_JWTS)) {
    const r = verifyUserJwt(typeof token === 'function' ? token() : token, JWT_SECRET);
    assert.match(r.reason ?? '', reason, name);
    assert.equal(r.email, undefined, name);
  }
  // El nombre va tal cual en el JWT y codificado en la cabecera plana.
  const plain = {'x-openwebui-user-email': 'Ana@example.com', 'x-openwebui-user-name': 'Ana%20P%C3%A9rez'};
  assert.deepEqual(
    identityFrom(n => plain[n], {}),
    {email: 'ana@example.com', name: 'Ana Pérez'},
  );
  assert.equal(verifyUserJwt(jwt({name: '100%25'}), JWT_SECRET).name, '100%25');
});

test('MCP_USER_JWT_SECRET: 32 caracteres o más, y oculto en --config, errores y registro', () => {
  const env = {BOOKSTACK_URL: 'https://wiki.test', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'};
  const c = loadConfig({...env, MCP_USER_JWT_SECRET: `  ${JWT_SECRET}\n`});
  assert.equal(c.user_jwt_secret, JWT_SECRET, 'sin espacios alrededor, como lo lee Open WebUI');
  assert.doesNotMatch(JSON.stringify(describeConfig(c)), new RegExp(JWT_SECRET));
  assert.throws(
    () => loadConfig({...env, MCP_USER_JWT_SECRET: 'corto-SECRETO'}),
    e => /MCP_USER_JWT_SECRET.*32 caracteres/.test(e.message) && !/SECRETO/.test(e.message),
  );
  assert.equal(loadConfig(env).user_jwt_secret, undefined);
  assert.doesNotMatch(jsonLine({headers: {'x-openwebui-user-jwt': jwt()}}), /eyJ/);
});

test('Con MCP_USER_JWT_SECRET, la identidad sale solo del JWT: las cabeceras planas no valen ni de respaldo', async t => {
  const bs = await wiki();
  const {file} = tokensFile(t, {'ana@example.com': ANA, 'luis@example.com': LUIS});
  const {call, attach, logs} = await serve(t, bs, {
    user_tokens_file: file,
    allow_user_token_header: false,
    user_jwt_secret: JWT_SECRET,
    chat_images: true,
    index_enabled: false,
  });
  const signed = (claims, extra = {}) => ({'X-OpenWebUI-User-Jwt': jwt(claims), ...extra});
  const spoof = as('ana@example.com');
  for (const [name, [token]] of Object.entries(BAD_JWTS)) {
    const value = typeof token === 'function' ? token() : token;
    const headers = {...spoof, ...(value ? {'X-OpenWebUI-User-Jwt': value} : {})};
    assert.equal((await call(headers, 'read_page', {id: 20})).error.code, 'INVALID_IDENTITY', name);
  }
  assert.equal((await call({}, 'health')).error.code, 'INVALID_IDENTITY', 'sin ninguna identidad tampoco');
  assert.deepEqual([(await attach(spoof))[0], (await attach({}))[0]], [403, 403]);
  assert.equal(bs.calls.length, 0, 'nada llega a BookStack');
  const entry = logs.find(e => e.status === 'INVALID_IDENTITY');
  assert.match(entry.motivo, /falta la cabecera/);
  assert.equal(entry.usuario, undefined, 'un correo sin comprobar no se anota como si fuera la persona');

  assert.equal((await call(signed(), 'read_page', {id: 20})).ok, true);
  // El correo plano no manda sobre el firmado.
  const luisSigned = signed({email: 'luis@example.com'}, spoof);
  assert.equal((await call(luisSigned, 'read_page', {id: 20})).error.code, 'NOT_FOUND');
  assert.deepEqual([...new Set(bs.calls.map(c => c.account))], ['ana', 'luis']);
  assert.equal(logs.at(-1).usuario, 'luis@example.com');
  assert.deepEqual(await attach(signed()), [200, 1]);

  // La autoría del cambio también sale del JWT.
  const args = {page_id: 1, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'Prueba'}};
  const p = await call(signed({}, {'X-OpenWebUI-User-Name': 'Otra'}), 'propose_page_update', args);
  assert.match(JSON.stringify(p.data), /Ana Pérez \(ana@example\.com\)/);
  assert.equal((await call(signed(), 'apply_change', {change_id: p.data.change_id, confirmed: true})).ok, true);
  assert.equal(bs.pages[0].editor, 'ana');
  assert.doesNotMatch(JSON.stringify(logs), /eyJ/);
});

test('Sin MCP_USER_JWT_SECRET, el JWT se ignora y la cabecera plana funciona como siempre', async t => {
  const bs = await wiki();
  const {file} = tokensFile(t, {'ana@example.com': ANA, 'luis@example.com': LUIS});
  const {call} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
  const both = {...as('luis@example.com'), 'X-OpenWebUI-User-Jwt': jwt()};
  assert.equal((await call(both, 'read_page', {id: 20})).error.code, 'NOT_FOUND');
  assert.equal((await call({'X-OpenWebUI-User-Jwt': jwt()}, 'health')).error.code, 'USER_TOKEN_REQUIRED');
});

test('Deshacer: si el token de la persona ha cambiado, no puede recuperar lo que vio la otra cuenta', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'ana@example.com': ANA});
  const {call} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
  const who = as('ana@example.com');
  const change = async args => {
    const p = await call(who, 'propose_page_update', {page_id: 1, ...args});
    if (!p.ok) return p;
    return call(who, 'apply_change', {change_id: p.data.change_id, confirmed: true});
  };
  const original = bs.pages[0].markdown;
  assert.equal((await change({operations: [{op: 'append', markdown: 'Nota nueva.'}]})).ok, true);
  write({'ana@example.com': LUIS}); // ahora entra con otra cuenta, que también puede leer la página
  const r = await change({deshacer: true, operations: []});
  assert.equal(r.error.code, 'ACCESS_DENIED');
  assert.match(r.error.message, /token de BookStack de esta persona ha cambiado/);
  assert.doesNotMatch(JSON.stringify(r), /cups-especial/);
  assert.equal(bs.pages[0].revision_count, 2);
  write({'ana@example.com': ANA});
  assert.equal((await change({deshacer: true, operations: []})).ok, true, 'con el suyo sí');
  assert.ok(!bs.pages[0].markdown.includes('Nota nueva.'));
  assert.ok(bs.pages[0].markdown.startsWith(original.trimEnd()));
});

test('/adjuntos: en modo estricto exige el token personal, y rechaza una cabecera de token mal formada', async t => {
  const bs = await wiki();
  const {file, write} = tokensFile(t, {'ana@example.com': ANA});
  const strict = await serve(t, bs, {user_tokens_file: file, chat_images: true, index_enabled: false});
  assert.deepEqual(await strict.attach(as('ana@example.com')), [200, 1]);
  const [status, message] = await strict.attach(as('eva@example.com'));
  assert.equal(status, 403);
  assert.match(message, /token personal/);
  assert.equal((await strict.attach(as('ana@example.com', 'mal-SECRETO')))[0], 403);
  assert.deepEqual(await strict.attach(as('eva@example.com', LUIS)), [200, 1], 'con el suyo en la cabecera');
  assert.equal((await strict.attach({}))[0], 400);
  write('{');
  assert.equal((await strict.attach(as('ana@example.com')))[0], 503);
  const denied = strict.logs.filter(e => e.event === 'chat_image' && e.status !== 'ok').map(e => e.status);
  assert.deepEqual(denied, ['USER_TOKEN_REQUIRED', 'INVALID_USER_TOKEN', 'USER_TOKENS_UNAVAILABLE']);
  assert.doesNotMatch(JSON.stringify(strict.logs), /SECRETO|secretode/);

  const bs2 = await wiki();
  const loose = await serve(t, bs2, {chat_images: true, index_enabled: false});
  assert.deepEqual(await loose.attach(as('eva@example.com')), [200, 1], 'sin modo estricto no hace falta');
  assert.equal((await loose.attach(as('eva@example.com', 'mal')))[0], 403);
});

test('recent_changes y get_image: cada persona recibe solo lo de sus libros', async t => {
  const bs = await wiki();
  const now = new Date().toISOString();
  for (const p of bs.pages) p.updated_at = now;
  for (const [id, page, book_id] of [
    [7, 3, 1],
    [8, 20, 2],
  ]) {
    const image = `/uploads/images/gallery/2026-12/${id}.png`;
    bs.gallery.push({id, path: image, book_id, data: makePng(id)});
    bs.pages.find(p => p.id === page).raw_html = `<h2>Captura</h2><p><img src="${bs.url}${image}" alt="x"></p>`;
  }
  const {call, logs, outputs} = await serve(t, bs);
  await indexed(logs);
  const recent = async who => (await call(who, 'recent_changes', {days: 7})).data;
  const [deAna, deLuis] = [await recent(ana), await recent(luis)];
  assert.deepEqual([deAna.items.map(x => x.id), deAna.total], [[1, 2, 3, 20], 4]);
  assert.deepEqual([deLuis.items.map(x => x.id), deLuis.total], [[1, 2, 3], 3], 'ni siquiera en el recuento');

  assert.equal((await call(ana, 'get_image', {page_id: 20})).data.image_id, 8);
  assert.equal((await call(luis, 'get_image', {page_id: 3})).data.image_id, 7);
  assert.equal((await call(luis, 'get_image', {page_id: 20})).error.code, 'NOT_FOUND');
  // Una página suya que enlaza la captura de otra: BookStack tampoco se la da.
  bs.pages[0].raw_html = `<img src="${bs.url}/uploads/images/gallery/2026-12/8.png">`;
  assert.equal((await call(luis, 'get_image', {page_id: 1})).error.code, 'ACCESS_DENIED');
  const png = makePng(8).toString('base64');
  assert.ok(outputs.some(o => o.email === 'ana@example.com' && o.text.includes(png)));
  assert.ok(!outputs.some(o => o.email === 'luis@example.com' && o.text.includes(png)));
  const images = bs.calls.filter(c => c.route.startsWith('image-gallery'));
  assert.ok(images.length && images.every(c => c.account !== 'comun'));
});

test('403: distingue token caducado, cuenta sin acceso a la API y falta de permiso, sin copiar la respuesta', async t => {
  const bs = await wiki();
  const {call} = await serve(t, bs, {index_enabled: false});
  const says = async message => {
    bs.control.reject = () => [403, message === null ? '<html>' : {error: {message: `${message} RASTRO`}}];
    const r = await call(luis, 'read_page', {id: 1});
    assert.equal(r.error.code, 'ACCESS_DENIED');
    assert.doesNotMatch(JSON.stringify(r), /RASTRO/);
    return r.error.message;
  };
  for (const m of [
    'The authorization token used has expired',
    'El token de autorización usado ha caducado',
    'Das verwendete Autorisierungstoken ist abgelaufen',
    "Le jeton d'autorisation utilisé a expiré",
    '所使用的身份令牌已过期',
  ])
    assert.match(await says(m), /el token de BookStack de esta persona ha caducado/, m);
  for (const m of [
    'The owner of the used API token does not have permission to make API calls',
    'El propietario del token API usado no tiene permiso para hacer llamadas API',
  ])
    assert.match(await says(m), /«API de sistema de acceso»/, m);
  const forbidden = await says('You do not have permission to perform the requested action.');
  assert.match(forbidden, /no tiene permiso para esto/);
  assert.doesNotMatch(forbidden, /caducado/);
  assert.match(await says(null), /no tiene permiso, o su token ha caducado/, 'si no se sabe, se dicen las dos');
});

/** Sesión de Ana sobre una API de mentira: fail es el error de cada lectura, o null. */
function visibilitySession(t) {
  const realNow = Date.now;
  let offset = 0;
  t.after(() => (Date.now = realNow));
  Date.now = () => realNow() + offset;
  const state = {fail: null, reads: 0};
  const api = {
    personal: true,
    withToken: () => api,
    async get(route) {
      state.reads++;
      if (state.fail) throw state.fail;
      return route === 'pages' ? {data: [{id: 1, book_id: 1}], total: 1} : {data: [], total: 0};
    },
  };
  const logs = [];
  const index = {log: e => logs.push(e), ready: false, pages: new Map(), unread: []};
  const {session} = new UserSessions(settings('https://wiki.test'), {api, index}).resolve(ANA);
  return {session, state, logs, wait: s => (offset += s * 1000)};
}

test('Lista de páginas visibles: con BookStack saturado se sirve la anterior, dos minutos como mucho', async t => {
  const {session, state, logs, wait} = visibilitySession(t);
  const first = await session.visible();
  assert.deepEqual(first.pages, [1]);
  for (const code of ['BUSY', 'TIMEOUT', 'RATE_LIMITED']) {
    state.fail = new AppError(code, 'x', true);
    wait(61);
    assert.equal(await session.visible(), first, code);
    assert.ok(logs.some(e => e.event === 'user_view_stale' && e.motivo === code));
    // Mientras tanto no se insiste en cada petición: eso cargaría más a BookStack.
    const {reads} = state;
    assert.equal(await session.visible(), first);
    assert.equal(state.reads, reads);
    state.fail = null;
    wait(11);
    const renewed = await session.visible();
    assert.notEqual(renewed, first, 'y en cuanto puede, se renueva');
    session.visibility.data = first;
  }
  state.fail = new AppError('BUSY', 'x', true);
  wait(181);
  await assert.rejects(session.visible(), {code: 'BUSY'}, 'pasado el margen, no se alarga más un permiso retirado');
  assert.equal(await session.view(), null);
  assert.ok(logs.some(e => e.event === 'user_view_degraded' && e.motivo === 'BUSY' && e.message));
});

test('Lista de páginas visibles: si BookStack rechaza el token, la anterior no vale ni un segundo', async t => {
  const {session, state, wait} = visibilitySession(t);
  await session.visible();
  state.fail = new AppError('ACCESS_DENIED', 'x');
  wait(61);
  await assert.rejects(session.view(), {code: 'ACCESS_DENIED'});
  state.fail = new AppError('BUSY', 'x', true);
  await assert.rejects(session.visible(), {code: 'BUSY'}, 'tampoco reaparece después');
});

test('Vista que no cabe en memoria o a la que le faltan páginas: queda en el registro, sin repetirse', async t => {
  const bs = await wiki();
  const {api, index} = await views(bs);
  t.after(async () => (await api.close(), await bs.close()));
  const logs = [];
  index.log = e => logs.push(e);
  const all = new IndexViews(index);
  const visibility = {pages: [1, 2], books: new Map(), chapters: new Map(), key: 'x'};
  index.heapBudget = index.memoryBytes() * 1.2;
  for (let i = 0; i < 3; i++) assert.equal(all.for(visibility), null);
  assert.equal(logs.length, 1);
  assert.deepEqual([logs[0].event, logs[0].motivo, logs[0].paginas], ['user_view_degraded', 'memoria', 2]);
  assert.match(logs[0].message, /max-old-space-size/);
  assert.equal(all.for({...visibility, pages: [1, 999]}), null);
  assert.equal(all.for(null), null);
  assert.deepEqual(
    logs.map(e => e.motivo),
    ['memoria', 'faltan_en_el_indice', 'demasiadas_paginas'],
  );
  index.heapBudget = Infinity;
  assert.ok(all.for(visibility));
});

test('Con tokens personales, los libros que la persona no ve no se nombran ni por su número', async t => {
  const bs = await wiki();
  const {call} = await serve(t, bs, {write_all: false, write_books: [1, 2], index_enabled: false});
  const args = {page_id: 1, operations: [{op: 'append', markdown: 'x'}]};
  assert.equal((await call(luis, 'propose_page_update', args)).ok, true);
  const r = await call(luis, 'propose_new_page', {name: 'Nueva', markdown: '## A\n\nb', book_name: 'zzz'});
  assert.equal(r.error.code, 'INVALID');
  assert.match(r.error.message, /1 «Manual general»\./);
  assert.doesNotMatch(r.error.message, /sin acceso|\b2 «/);
});
