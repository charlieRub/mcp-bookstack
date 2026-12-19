import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {config, fakeCredentials} from './helpers.mjs';
import {validateConfig, loadConfig} from '../src/config.mjs';
import {publicError} from '../src/errors.mjs';
for (const url of [
  'http://wiki.empresa.test',
  'https://usuario:secreto@wiki.test',
  'https://wiki.test/api',
  'https://wiki.test?token=x',
  'https://wiki.test/#x',
  'file:///etc/passwd',
]) {
  test('Configuración rechaza destino inseguro ' + url.replace('usuario:secreto@', ''), () =>
    assert.throws(() => config(url)),
  );
}
test('HTTPS y HTTP de loopback permitidos; el modo remoto añade HTTPS obligatorio', () => {
  assert.equal(config('https://wiki.test/').base_url, 'https://wiki.test');
  assert.equal(config('http://localhost:6875').allow_http, false);
});
test('Límites y campos desconocidos se validan', () => {
  assert.throws(() => config('https://wiki.test', {concurrency: 0}));
  assert.throws(() => validateConfig({base_url: 'https://wiki.test', ...fakeCredentials, typo: true}));
});
test('Se rechaza desactivar TLS y las credenciales de entorno incompletas', () => {
  assert.throws(() => loadConfig({NODE_TLS_REJECT_UNAUTHORIZED: '0'}));
  assert.throws(() => loadConfig({BOOKSTACK_TOKEN_ID: 'solo-id'}));
});
test('Archivo de secretos requiere permisos 600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({base_url: 'https://wiki.test', ...fakeCredentials}), {mode: 0o644});
    assert.throws(() => loadConfig({BOOKSTACK_CONFIG_FILE: file}));
    fs.chmodSync(file, 0o600);
    assert.equal(loadConfig({BOOKSTACK_CONFIG_FILE: file}).token_id, 'id-prueba');
  } finally {
    fs.rmSync(dir, {recursive: true});
  }
});
test('Errores desconocidos no exponen cabeceras, URL, mensajes o secretos', () => {
  assert(!JSON.stringify(publicError(new Error('Authorization: Token supersecreto'))).includes('supersecreto'));
});

test('Configuración completa por variables de entorno (mcp.env en Docker)', async () => {
  const {loadConfig} = await import('../src/config.mjs');
  const c = loadConfig({
    BOOKSTACK_URL: 'https://wiki.example.com',
    BOOKSTACK_TOKEN_ID: 'abc',
    BOOKSTACK_TOKEN_SECRET: 'def',
    BOOKSTACK_WRITE_BOOKS: '12, 34',
    BOOKSTACK_WRITE_AUTHOR: 'Asistente',
    BOOKSTACK_PUBLIC_URL: 'https://wiki.example.com',
  });
  assert.equal(c.base_url, 'https://wiki.example.com');
  assert.deepEqual(c.write_books, [12, 34]);
  assert.equal(c.write_enabled, true);
  assert.equal(c.write_author, 'Asistente');
  assert.equal(
    loadConfig({BOOKSTACK_URL: 'https://wiki.example.com', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'})
      .write_enabled,
    false,
    'sin libros: solo lectura',
  );
  assert.throws(
    () =>
      loadConfig({
        BOOKSTACK_URL: 'https://w.es',
        BOOKSTACK_TOKEN_ID: 'a',
        BOOKSTACK_TOKEN_SECRET: 'b',
        BOOKSTACK_WRITE_BOOKS: 'todos',
      }),
    /IDs numéricos/,
  );
  assert.throws(
    () => loadConfig({BOOKSTACK_URL: 'http://wiki.example.com', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'}),
    /HTTPS/,
    'HTTP remoto exige permiso explícito',
  );
});

test('BOOKSTACK_TOOLS limita las herramientas de lectura expuestas y rechaza nombres desconocidos', () => {
  const base = {BOOKSTACK_URL: 'https://wiki.example.com', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'};
  assert.deepEqual(loadConfig({...base, BOOKSTACK_TOOLS: 'search, read_page,list_content'}).enabled_tools, [
    'search',
    'read_page',
    'list_content',
  ]);
  assert.ok(loadConfig(base).enabled_tools.includes('get_image'), 'sin la variable, el valor por defecto no cambia');
  assert.throws(() => loadConfig({...base, BOOKSTACK_TOOLS: 'search,delete_everything'}));
});

const ENV = {
  BOOKSTACK_URL: 'https://wiki.example.com',
  BOOKSTACK_TOKEN_ID: 'mi-id',
  BOOKSTACK_TOKEN_SECRET: 'mi-secreto',
};

test('Opciones: cada una tiene variable propia, explicación y un valor por defecto válido', async () => {
  const {OPTIONS, DEFAULTS} = await import('../src/config.mjs');
  const variables = Object.values(OPTIONS)
    .map(([v]) => v)
    .filter(Boolean);
  assert.equal(new Set(variables).size, variables.length, 'ninguna variable repetida');
  for (const [k, [, , explicacion]] of Object.entries(OPTIONS)) assert.ok(explicacion?.length > 10, k);
  const c = loadConfig(ENV);
  for (const [k, v] of Object.entries(DEFAULTS)) assert.deepEqual(c[k], v, k);
});

test('Opciones: un valor incorrecto se explica con nombre y límites, sin repetir el valor', () => {
  assert.throws(() => loadConfig({...ENV, PER_PAGE_CAP: '99'}), /per_page_cap \(PER_PAGE_CAP\): 1–10/);
  assert.throws(() => loadConfig({...ENV, INDEX_SKIP_META: 'quizas'}), /true \/ false/);
  assert.throws(
    () => loadConfig({...ENV, BOOKSTACK_TOKEN_SECRET: 'con espacio'}),
    e => !e.message.includes('con espacio'),
  );
});

test('Opciones: con EmbeddingGemma se aplican sus plantillas, y se pueden cambiar', () => {
  const emb = {...ENV, EMBED_URL: 'http://emb:8080/v1/embeddings'};
  assert.match(loadConfig({...emb, EMBED_MODEL: 'embeddinggemma'}).embed_query_prefix, /^task: search result/);
  assert.equal(loadConfig({...emb, EMBED_MODEL: 'embeddinggemma', EMBED_QUERY_PREFIX: ''}).embed_query_prefix, '');
  assert.equal(loadConfig({...emb, EMBED_MODEL: 'otro'}).embed_query_prefix, undefined);
  assert.equal(loadConfig({...emb, EMBED_DOC_TEMPLATE: 'a\\nb'}).embed_doc_template, 'a\nb');
});

test('--config: muestra lo cambiado frente al valor por defecto y nunca los secretos', async () => {
  const {execFileSync} = await import('node:child_process');
  const {ROOT} = await import('./helpers.mjs');
  const salida = execFileSync(process.execPath, [ROOT + 'src/cli.mjs', '--config'], {
    env: {PATH: process.env.PATH, ...ENV, EMBED_API_KEY: 'clave-emb', PER_PAGE_CAP: '2'},
    encoding: 'utf8',
  });
  for (const x of ['mi-id', 'mi-secreto', 'clave-emb']) assert.ok(!salida.includes(x), x);
  const c = JSON.parse(salida);
  assert.deepEqual(c['Búsqueda'].per_page_cap, {valor: 2, por_defecto: 3});
  assert.equal(c['Búsqueda'].fusion_k ?? c['Embeddings (opcional)'].fusion_k, 20);
});

test('docs/OPCIONES.md está al día con src/config.mjs (npm run docs:options)', async () => {
  const {generar} = await import('../scripts/generate-options.mjs');
  const {ROOT} = await import('./helpers.mjs');
  assert.equal(fs.readFileSync(ROOT + 'docs/OPCIONES.md', 'utf8'), generar());
});
