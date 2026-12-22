// Token de BookStack por persona. El BookStack simulado aplica permisos por token, como el real: cada cuenta ve y edita lo suyo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {BookStackApi} from '../src/bookstack-api.mjs';
import {loadConfig, parseToken, validateConfig} from '../src/config.mjs';
import {jsonLine} from '../src/errors.mjs';
import {startHttpBearer} from '../src/http-bearer.mjs';
import {SectionIndex} from '../src/search-index.mjs';
import {IndexViews, loadVisibility} from '../src/user-index.mjs';
import {UserSessions, UserTokensFile} from '../src/user-tokens.mjs';
import {json, mockServer, spawnClient} from './helpers.mjs';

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
  const render = (p, account) =>
    p.raw_html.replace('{{@20}}', account.read.includes(2) ? 'El plus zafiro pegado de otra.' : '');
  const bs = await mockServer(async (req, res) => {
    const token = String(req.headers.authorization).replace(/^Token /, '');
    const account = accounts[token];
    const url = new URL(req.url, 'http://x');
    const route = url.pathname.replace('/api/', '');
    calls.push({account: account?.name, method: req.method, route});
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
  return {...bs, pages, calls, accounts};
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
  return {call, logs, outputs, h};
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
  const {call, logs} = await serve(t, bs, {user_tokens_file: file, index_enabled: false});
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
  assert.throws(() => new UserTokensFile(file), /permisos 600/);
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
