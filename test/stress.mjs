// Prueba de resistencia: datos aleatorios, fallos provocados, ataques HTTP, carga y memoria, con un BookStack simulado.
// Uso: npm run test:stress            (SEMILLA=123 repite una ejecución; VUELTAS=10 la hace más larga)
// Comprueba propiedades que deben cumplirse SIEMPRE, no casos sueltos:
//   · añadir nunca quita ni cambia líneas · lo que dice el MCP coincide con lo que hay en BookStack
//   · un cambio confirmado se guarda una vez como mucho · todo lo guardado está en la auditoría
import net from 'node:net';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {startHttpBearer} from '../src/http-bearer.mjs';
import {WriteService} from '../src/write.mjs';
import {BookStackApi} from '../src/bookstack-api.mjs';
import {SectionIndex} from '../src/search-index.mjs';
import {WikiService} from '../src/service.mjs';
import {listHeadings} from '../src/text.mjs';
import {config, json, mockServer} from './helpers.mjs';

const semilla = Number(process.env.SEMILLA ?? Date.now() % 1e9),
  VUELTAS = Number(process.env.VUELTAS ?? 1);
let estado = semilla;
const azar = () => {
  estado = (estado + 0x6d2b79f5) | 0;
  let t = Math.imul(estado ^ (estado >>> 15), 1 | estado);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const entero = n => Math.floor(azar() * n),
  uno = xs => xs[entero(xs.length)],
  prob = p => azar() < p;
console.log(`semilla ${semilla}`);

let total = 0,
  malos = 0;
const fallos = new Map();
const comprobar = (ok, regla, detalle) => {
  total++;
  if (ok) return;
  malos++;
  if (!fallos.has(regla)) {
    fallos.set(regla, 0);
    console.log(`✖ ${regla}\n${String(detalle?.() ?? '').slice(0, 1500)}`);
  }
  fallos.set(regla, fallos.get(regla) + 1);
};
const apartado = n => console.log(`— ${n}`);

// ------------------------------------------------------------------ BookStack simulado, con fallos a voluntad
async function bookstack() {
  const bs = {demora: 0, paginas: new Map(), capitulos: new Map(), fallo: () => null, escrituras: 0, siguiente: 1};
  const libro = {id: 1, name: 'Libro'};
  const alta = (mapa, d) => {
    const x = {id: bs.siguiente++, revision_count: 1, updated_at: String(bs.siguiente), tags: [], draft: false, ...d};
    mapa.set(x.id, x);
    return x;
  };
  bs.pagina = (markdown, name = `P${bs.siguiente}`) => alta(bs.paginas, {name, markdown, book_id: 1, chapter_id: 0});
  const m = await mockServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'),
      [, , tipo, id] = url.pathname.split('/');
    let cuerpo = '';
    for await (const t of req) cuerpo += t;
    const mapa = tipo === 'chapters' ? bs.capitulos : bs.paginas;
    if (bs.demora) await new Promise(r => setTimeout(r, bs.demora));
    const escribe = req.method !== 'GET',
      f = bs.fallo(req.method, tipo);
    if (f === 'corte-antes') return req.socket.destroy();
    if (typeof f === 'number') return json(res, {error: 'x'}, f);
    let r;
    if (escribe) {
      bs.escrituras++;
      const d = JSON.parse(cuerpo);
      if (req.method === 'POST') r = alta(mapa, {chapter_id: 0, ...d, ...(d.chapter_id ? {book_id: 1} : {})});
      else {
        r = mapa.get(Number(id));
        Object.assign(r, d, {revision_count: r.revision_count + 1, updated_at: String(++bs.siguiente)});
      }
    } else if (tipo === 'books') r = id ? libro : {data: [libro], total: 1};
    else if (tipo === 'search' || tipo === 'shelves') r = {data: [], total: 0};
    else if (id) r = mapa.get(Number(id));
    else {
      const nombre = url.searchParams.get('filter[name]');
      const todas = [...mapa.values()].filter(x => !nombre || x.name === nombre),
        desde = Number(url.searchParams.get('offset') ?? 0);
      r = {
        data: todas.slice(desde, desde + Number(url.searchParams.get('count') ?? 100)).map(({markdown, ...x}) => x),
        total: todas.length,
      };
    }
    if (f === 'corte-despues') return req.socket.destroy();
    if (f === '500-despues') return json(res, {error: 'x'}, 500);
    if (f === 'basura') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      return res.end('<html>');
    }
    if (!r) return json(res, {error: 'no existe'}, 404);
    return json(res, r);
  });
  return Object.assign(bs, {url: m.url, close: m.close});
}

// ------------------------------------------------------------------ 1. Ediciones aleatorias
const TEXTOS = [
  'Línea normal.',
  'ñandú 日本語 🚀 á',
  '- punto',
  '1. paso',
  '> cita',
  'a | b | c',
  '$& $$ $1 \\n',
  '<b>html</b> &amp;',
  '\\| escapado',
  '   sangría',
  '***',
  'C:\\ruta\\x',
];
const CODIGO = [
  ['```bash', '# comentario de script', 'ps aux | grep x', '| tee salida', '## otro', '```'],
  ['~~~', '| A | B |', '| --- | --- |', '| ejemplo | 1 |', '~~~'],
  ['```', '## Datos', '```'],
];
const TITULOS = ['Datos', 'Puertos', 'Red (LAN)', 'Contacto ñ', 'Copias', 'Registro de cambios'];
const tabla = () => [
  '| Nombre | Valor |',
  '| --- | --- |',
  ...Array.from({length: entero(4)}, (_, i) => `| f${i}-${entero(9)} | v${entero(99)} |`),
];
function documento() {
  const l = prob(0.7) ? ['Introducción.'] : [];
  for (const t of TITULOS.filter(() => prob(0.6))) {
    l.push('', `${'#'.repeat(2 + entero(2))} ${t}`, '');
    for (let i = entero(3); i >= 0; i--)
      l.push(...uno([() => [uno(TEXTOS)], () => uno(CODIGO), () => ['', ...tabla(), '']])());
  }
  return l.join(prob(0.15) ? '\r\n' : '\n');
}
const trozoMd = () =>
  uno([
    () => uno(TEXTOS),
    () => uno(CODIGO).join('\n'),
    () => `${uno(TEXTOS)}\n\n${uno(TEXTOS)}`,
    () => '| nuevo | 1 |',
    () => '```bash\nls -l',
    () => tabla().join('\n'),
  ])();
const operacion = () =>
  uno([
    () => ({
      op: 'add_table_row',
      heading: uno(TITULOS),
      row: [`n${entero(999)}`, uno(['1', 'a|b', 'dos\nlíneas', '', '🚀'])],
    }),
    () => ({
      op: 'append_to_section',
      heading: uno(TITULOS),
      markdown: trozoMd(),
      ...(prob(0.4) ? {formato_libre: true} : {}),
      ...(prob(0.3) ? {crear_seccion: true} : {}),
    }),
    () => ({op: 'add_section', heading: uno(['Nueva', 'Otra', ...TITULOS]), markdown: trozoMd()}),
    () => ({op: 'append', markdown: trozoMd()}),
  ])();
/** ¿Están todas las líneas de «a», en el mismo orden, dentro de «b»? */
const contenidas = (a, b) => {
  let i = 0;
  for (const l of b) if (i < a.length && l === a[i]) i++;
  return i === a.length;
};
const lineas = md =>
  md
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter(l => l.trim());
const codigoAbierto = md => lineas(md).filter(l => /^\s*(```|~~~)/.test(l)).length % 2 === 1;

const bs = await bookstack();
const cfg = config(bs.url, {
  write_enabled: true,
  write_books: [1],
  max_retries: 0,
  request_timeout_ms: 2000,
  request_budget_ms: 3000,
});
const api = new BookStackApi(cfg);
apartado('ediciones aleatorias');
let aplicadas = 0;
for (let n = 0; n < 3000 * VUELTAS; n++) {
  const original = documento(),
    p = bs.pagina(original),
    antes = bs.escrituras;
  const w = new WriteService(api, cfg),
    ops = Array.from({length: 1 + entero(3)}, operacion);
  const ver = () => JSON.stringify({ops}, null, 1) + '\n--- original\n' + original + '\n--- guardado\n' + p.markdown;
  let propuesta;
  try {
    propuesta = await w.proposeUpdate({page_id: p.id, operations: ops, changelog: {cambio: 'cambio de prueba'}});
  } catch (e) {
    comprobar(e.name === 'AppError', 'los rechazos son errores previstos', () => e.stack + ver());
    comprobar(
      !['DESTRUCTIVE', 'ROWS_REMOVED'].includes(e.code),
      'añadir nunca se toma por borrado',
      () => e.message + ver(),
    );
  }
  comprobar(bs.escrituras === antes && p.markdown === original, 'proponer no escribe', ver);
  if (propuesta) {
    const r = await w.apply({change_id: propuesta.change_id, confirmed: true});
    aplicadas++;
    const A = lineas(original),
      D = lineas(p.markdown);
    comprobar(r.aplicado && bs.escrituras === antes + 1, 'aplicar escribe una vez', ver);
    comprobar(contenidas(A, D), 'añadir conserva todas las líneas y su orden', ver);
    const tA = listHeadings(A).map(t => t.text),
      tD = listHeadings(D).map(t => t.text);
    comprobar(contenidas(tA, tD), 'todos los títulos siguen siendo títulos', ver);
    comprobar(tD.filter(t => t === 'Registro de cambios').length === 1, 'hay un único Registro de cambios', ver);
    comprobar(codigoAbierto(p.markdown) === codigoAbierto(original), 'no se deja ningún bloque de código abierto', ver);
    for (const c of lineas(original)
      .join('\n')
      .match(/^(```|~~~)[\s\S]*?^\1$/gm) ?? [])
      comprobar(lineas(p.markdown).join('\n').includes(c), 'el código existente no se toca', ver);
  }
  bs.paginas.delete(p.id);
}
console.log(`  ${aplicadas} cambios aplicados`);

apartado('sustituciones y borrados encubiertos');
for (let n = 0; n < 2000 * VUELTAS; n++) {
  const original = documento().replace(/\r\n/g, '\n'),
    p = bs.pagina(original),
    w = new WriteService(api, cfg),
    L = original.split('\n');
  const i = entero(L.length),
    find = L.slice(i, i + 1 + entero(4)).join('\n'),
    replace = uno(['$& nuevo $1', 'texto', '', '## Título nuevo']);
  if (!find.trim() || original.split(find).length !== 2) {
    bs.paginas.delete(p.id);
    continue;
  }
  const op = prob(0.7)
    ? {op: 'replace_text', find, replace}
    : {op: 'replace_section', heading: uno(TITULOS), markdown: 'texto nuevo'};
  const ver = () => JSON.stringify(op) + '\n--- original\n' + original + '\n--- guardado\n' + p.markdown;
  const pr = await w.proposeUpdate({page_id: p.id, operations: [op], changelog: {cambio: 'prueba'}}).catch(e => {
    comprobar(e.name === 'AppError', 'los rechazos son errores previstos', () => e.stack + ver());
    return null;
  });
  if (pr) {
    await w.apply({change_id: pr.change_id, confirmed: true});
    const D = lineas(p.markdown),
      datos = ls => ls.filter(l => /^\| f\d/.test(l)).map(l => l.split('|')[1].trim());
    if (op.op === 'replace_text')
      comprobar(contenidas(lineas(original.replace(find, () => replace)), D), 'sustituir cambia solo ese texto', ver);
    const antes = datos(lineas(original)),
      despues = datos(D);
    comprobar(
      antes.every(f => despues.includes(f)),
      'no se pierden filas sin quitar_filas',
      ver,
    );
    // Un título puede cambiar de texto (renombrar una parte); lo que no puede es perderse una sección de ningún nivel.
    const porNivel = ls => listHeadings(ls).reduce((n, t) => ({...n, [t.level]: (n[t.level] ?? 0) + 1}), {});
    const nivelesAntes = porNivel(lineas(original)),
      nivelesDespues = porNivel(D);
    comprobar(
      Object.entries(nivelesAntes).every(([nivel, n]) => (nivelesDespues[nivel] ?? 0) >= n),
      'no desaparecen secciones',
      ver,
    );
    comprobar(!codigoAbierto(p.markdown), 'no se deja ningún bloque de código abierto', ver);
  }
  bs.paginas.delete(p.id);
}
apartado('corregir un comentario o una tubería dentro de un script no es borrar una sección ni una fila');
for (const [find, replace] of [
  ['# comentario de script', '# comentario nuevo'],
  ['| tee salida', '| tee otra'],
]) {
  const p = bs.pagina('Intro\n\n## Uso\n\n' + CODIGO[0].join('\n') + '\n');
  const e = await new WriteService(api, cfg)
    .proposeUpdate({
      page_id: p.id,
      operations: [{op: 'replace_text', find, replace}],
      changelog: {cambio: 'corrección'},
    })
    .then(
      () => null,
      x => x,
    );
  comprobar(!e, `se puede cambiar «${find}»`, () => e.message);
}
apartado('dos secciones con el mismo título: no se elige una en silencio');
{
  const p = bs.pagina('## Norte\n\n### Puertos\n\nuno\n\n## Centro\n\n### Puertos\n\ndos\n');
  const e = await new WriteService(api, cfg)
    .proposeUpdate({
      page_id: p.id,
      operations: [{op: 'append_to_section', heading: 'Puertos', markdown: 'nuevo'}],
      changelog: {cambio: 'prueba'},
    })
    .then(
      () => null,
      x => x,
    );
  comprobar(e?.code === 'AMBIGUOUS', 'título repetido → AMBIGUOUS', () => e?.message ?? 'aceptado sin avisar');
}

// ------------------------------------------------------------------ 2. Fallos de red y de BookStack al guardar
apartado('fallos provocados al guardar');
bs.paginas.clear();
bs.capitulos.clear();
const FALLOS = [null, null, 'corte-antes', 'corte-despues', '500-despues', 'basura', 403, 422, 429, 500, 503];
const contar = {};
for (let n = 0; n < 1500 * VUELTAS; n++) {
  const registro = [],
    w = new WriteService(api, cfg, e => registro.push(e));
  const name = `Página ${n}`,
    cap = `Capítulo ${n}`,
    conCapitulo = prob(0.5),
    soloCapitulo = !conCapitulo && prob(0.3);
  bs.fallo = () => null;
  const p = await (soloCapitulo
    ? w.proposeChapter({name: cap})
    : w.proposeNewPage({name, markdown: 'texto', ...(conCapitulo ? {chapter_name: cap, create_chapter: true} : {})}));
  bs.fallo = metodo => (metodo === 'GET' ? null : uno(FALLOS));
  let ultimo;
  for (let i = 0; i < 4; i++) {
    // quien chatea insiste hasta cuatro veces, y a veces dos a la vez
    const rs = await Promise.all(
      Array.from({length: prob(0.3) ? 2 : 1}, () =>
        w.apply({change_id: p.change_id, confirmed: true}).then(
          r => ({ok: true, r}),
          e => ({ok: false, e}),
        ),
      ),
    );
    for (const x of rs)
      if (!x.ok) comprobar(x.e.name === 'AppError', 'los fallos al guardar son errores previstos', () => x.e.stack);
    if (!ultimo || !['UNKNOWN_CHANGE', 'BUSY'].includes(rs[0].e?.code)) ultimo = rs[0];
  }
  const paginas = [...bs.paginas.values()].filter(x => x.name === name),
    caps = [...bs.capitulos.values()].filter(x => x.name === cap);
  const ver = () =>
    JSON.stringify(
      {
        ultimo: ultimo.e?.code ?? 'ok',
        mensaje: ultimo.e?.message,
        registro,
        paginas: paginas.length,
        caps: caps.length,
      },
      null,
      1,
    );
  const incierto = registro.some(e => e.resultado === 'incierto'),
    clase = ultimo.ok ? 'aplicado' : ultimo.e.code;
  contar[clase] = (contar[clase] ?? 0) + 1;
  comprobar(paginas.length <= 1 && caps.length <= 1, 'insistir nunca duplica', ver);
  comprobar(!ultimo.ok || (soloCapitulo ? caps : paginas).length === 1, 'si dice «aplicado», está guardado', ver);
  const anotadas = registro.filter(e => !e.resultado);
  comprobar(incierto || paginas.length + caps.length === anotadas.length, 'todo lo guardado está en la auditoría', ver);
  comprobar(
    !conCapitulo || !paginas.length || paginas[0].chapter_id === caps[0]?.id,
    'la página queda en su capítulo',
    ver,
  );
}
bs.fallo = () => null;
console.log('  resultados: ' + JSON.stringify(contar));

// ------------------------------------------------------------------ 3. Entradas hechas para colgar el proceso
apartado('entradas patológicas (tiempo lineal)');
{
  const N = 90000,
    rep = (s, n = N) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const raras = {
    espacios: '# a' + rep(' ') + 'b',
    barras: rep('|'),
    barrasEsp: rep('| '),
    guiones: '| a |\n|' + rep('-'),
    claves: rep('password '),
    claves2: rep('clave: '),
    eyJ: rep('eyJ'),
    eyJp: rep('eyJabcdefghij.'),
    tildes: rep('a\u0301'),
    acentos: rep('`'),
    rayas: rep(' —a-'),
    html: rep('<'),
    html2: rep('<h1'),
    amp: rep('&amp;'),
    b64: rep('aB3'),
    begin: rep('-----BEGIN A '),
    bearer: rep('Bearer '),
    saltos: rep('\n'),
    markHeadings: rep('## a\n'),
    filas: '| a | b |\n|---|---|\n' + rep('| x | y |\n'),
    punto: rep('1. '),
  };
  const indice = new SectionIndex(api, cfg);
  const servicio = new WikiService(api, cfg, indice);
  for (const [nombre, texto] of Object.entries(raras)) {
    const medir = async (que, fn) => {
      const t = performance.now();
      try {
        await fn();
      } catch (e) {
        comprobar(e.name === 'AppError', `${que}: error previsto`, () => nombre + '\n' + e.stack);
      }
      const ms = performance.now() - t;
      comprobar(ms < 1000, `${que} en menos de 1 s`, () => `${nombre}: ${ms.toFixed(0)} ms`);
    };
    const w = new WriteService(api, cfg),
      p = bs.pagina(`## Datos\n\n${texto}\n`);
    await medir('crear página', () => w.proposeNewPage({name: 'Rara ' + nombre, markdown: texto}));
    await medir('añadir a una página rara', () =>
      w.proposeUpdate({
        page_id: p.id,
        operations: [{op: 'append_to_section', heading: 'Datos', markdown: 'x', formato_libre: true}],
        changelog: {cambio: 'prueba'},
      }),
    );
    await medir('añadir texto raro', () =>
      w.proposeUpdate({page_id: p.id, operations: [{op: 'append', markdown: texto}], changelog: {cambio: 'prueba'}}),
    );
    await medir('indexar', () => indice.refresh());
    await medir('buscar', () => servicio.search({query: texto.slice(0, 300) || 'x', limit: 8}));
    bs.paginas.delete(p.id);
  }
}

// ------------------------------------------------------------------ 4. Ataques, carga y memoria por HTTP
bs.paginas.clear();
bs.capitulos.clear();
const PALABRAS =
  'servidor copia red puerto vlan certificado usuario nginx backup disco alerta proxy ldap dns correo'.split(' ');
for (let i = 0; i < 400; i++)
  bs.pagina(
    Array.from(
      {length: 4},
      () => `## ${uno(PALABRAS)} ${uno(PALABRAS)}\n\n${Array.from({length: 60}, () => uno(PALABRAS)).join(' ')}\n`,
    ).join('\n'),
    `${uno(PALABRAS)} ${uno(PALABRAS)} ${i}`,
  );
const BEARER = randomBytes(32).toString('hex'),
  registro = [];
const http = startHttpBearer(
  config(bs.url, {write_enabled: true, write_books: [1], audit: true}),
  {port: 0, bearer_token: BEARER, allowed_hosts: ['mcp.prueba'], max_connections: 256},
  {audit: e => registro.push(e)},
);
await once(http.server, 'listening');
const puerto = http.server.address().port;
while (!registro.some(e => e.event === 'index_refresh')) await new Promise(r => setTimeout(r, 50));
/** ¿Ha llegado ya la respuesta entera? (la conexión puede quedarse abierta) */
const completa = d => {
  const i = d.indexOf('\r\n\r\n');
  if (i < 0) return false;
  const n = d.match(/^content-length: (\d+)/im);
  return n ? Buffer.byteLength(d.slice(i + 4)) >= Number(n[1]) : d.endsWith('\r\n0\r\n\r\n');
};
const cruda = (texto, ms = 3000) =>
  new Promise(r => {
    const s = net.connect(puerto, '127.0.0.1');
    let d = '';
    s.on('data', x => {
      d += x;
      if (completa(d)) s.destroy();
    });
    s.on('error', () => {});
    s.on('close', () => r(d));
    s.setTimeout(ms, () => s.destroy());
    s.write(texto);
  });
const peticion = (
  cuerpo,
  {metodo = 'POST', ruta = '/mcp', host = 'mcp.prueba', auth = `Bearer ${BEARER}`, extra = ''} = {},
) =>
  cruda(
    `${metodo} ${ruta} HTTP/1.1\r\nHost: ${host}\r\n${auth ? `Authorization: ${auth}\r\n` : ''}Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n${extra}Connection: close\r\nContent-Length: ${Buffer.byteLength(cuerpo)}\r\n\r\n${cuerpo}`,
  );
const codigo = r => Number(r.match(/^HTTP\/1\.1 (\d+)/)?.[1] ?? 0);
const llamada = (name, args) =>
  JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}});
const BUENA = llamada('search', {query: 'servidor copia'});

apartado('ataques HTTP');
comprobar(codigo(await peticion(BUENA)) === 200, 'una petición correcta funciona', () => '');
for (const [que, esperado, o] of [
  ['sin token', 401, {auth: ''}],
  ['token incorrecto', 401, {auth: 'Bearer ' + 'x'.repeat(64)}],
  ['token recortado', 401, {auth: `Bearer ${BEARER.slice(0, -1)}`}],
  ['esquema Basic', 401, {auth: `Basic ${BEARER}`}],
  ['otro Host', 403, {host: 'malo.example'}],
  ['desde un navegador', 403, {extra: 'Origin: http://malo.example\r\n'}],
  ['otra ruta', 404, {ruta: '/mcp/../admin'}],
  ['ruta con parámetros', 404, {ruta: '/mcp?x=1'}],
  ['GET', 405, {metodo: 'GET'}],
  ['DELETE', 405, {metodo: 'DELETE'}],
]) {
  const r = await peticion(BUENA, o);
  comprobar(codigo(r) === esperado, `${que} → ${esperado}`, () => r);
  comprobar(!r.includes(BEARER) && !r.includes('secreto-prueba'), 'las respuestas no filtran credenciales', () => r);
}
{
  const r = await peticion(llamada('search', {query: 'x'.repeat(400000)}));
  comprobar([400, 413].includes(codigo(r)), 'cuerpo enorme rechazado', () => codigo(r) + r.slice(0, 300));
  const chunk = await cruda(
    `POST /mcp HTTP/1.1\r\nHost: mcp.prueba\r\nAuthorization: Bearer ${BEARER}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
      ('10000\r\n' + 'x'.repeat(65536) + '\r\n').repeat(8) +
      '0\r\n\r\n',
  );
  comprobar([0, 400, 413].includes(codigo(chunk)), 'cuerpo enorme sin longitud declarada rechazado', () =>
    chunk.slice(0, 300),
  );
  comprobar(
    [0, 400, 431].includes(codigo(await peticion(BUENA, {extra: `X-A: ${'a'.repeat(20000)}\r\n`}))),
    'cabeceras enormes rechazadas',
    () => '',
  );
  comprobar(
    codigo(
      await cruda(
        `POST /mcp HTTP/1.1\r\nHost: mcp.prueba\r\nAuthorization: Bearer ${BEARER}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
      ),
    ) !== 200,
    'longitud ambigua (request smuggling) rechazada',
    () => '',
  );
}
const VALORES = [
  null,
  true,
  -1,
  0,
  Infinity,
  1.5,
  '',
  'x',
  '\u0000',
  '../../etc',
  '\ud800',
  [],
  {},
  [[[]]],
  {__proto__: null},
  'x'.repeat(2000),
];
const NOMBRES = [
  'search',
  'read_page',
  'list_content',
  'read_container',
  'recent_changes',
  'get_image',
  'report_missing_doc',
  'propose_page_update',
  'propose_new_page',
  'apply_change',
  'no_existe',
  '__proto__',
  'constructor',
];
const CLAVES = [
  'query',
  'id',
  'page_id',
  'limit',
  'offset',
  'kind',
  'operations',
  'name',
  'markdown',
  'change_id',
  'confirmed',
  'tags',
  '__proto__',
  'constructor',
];
for (let n = 0; n < 1500 * VUELTAS; n++) {
  let cuerpo = prob(0.8)
    ? llamada(uno(NOMBRES), Object.fromEntries(Array.from({length: entero(5)}, () => [uno(CLAVES), uno(VALORES)])))
    : uno([
        '',
        '{',
        '[]',
        'null',
        '[[1]]',
        '{"jsonrpc":"2.0"}',
        '{"jsonrpc":"2.0","id":1,"method":"x"}',
        '['.repeat(30000),
      ]);
  if (prob(0.1)) cuerpo = cuerpo.slice(0, entero(cuerpo.length));
  const r = await peticion(cuerpo, {extra: 'X-OpenWebUI-User-Email: a@b.c\r\n'});
  comprobar(
    codigo(r) >= 200 && codigo(r) < 500,
    'una petición inválida no provoca un error 5xx',
    () => cuerpo.slice(0, 300) + '\n' + r.slice(0, 600),
  );
  comprobar(
    !/"INTERNAL"|node_modules|\.mjs:|secreto-prueba/.test(r),
    'una petición inválida no provoca fallos internos ni filtra rutas',
    () => cuerpo.slice(0, 300) + '\n' + r.slice(0, 900),
  );
}
{
  const lentas = Array.from({length: 60}, () => {
    const s = net.connect(puerto, '127.0.0.1');
    s.on('error', () => {});
    s.write('POST /mcp HTTP/1.1\r\nHost: mcp.prueba\r\n');
    return s;
  });
  await new Promise(r => setTimeout(r, 200));
  comprobar(codigo(await peticion(BUENA)) === 200, '60 conexiones lentas no impiden responder', () => '');
  lentas.forEach(s => s.destroy());
}

apartado('carga');
const cliente = async usuario => {
  const c = new Client({name: 'carga', version: '1'});
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${puerto}/mcp`), {
      requestInit: {
        headers: {Authorization: `Bearer ${BEARER}`, 'X-OpenWebUI-User-Email': usuario, 'X-OpenWebUI-Chat-Id': 'carga'},
      },
      fetch: hostFijo,
    }),
  );
  return c;
};
const {request} = await import('undici');
async function hostFijo(url, init) {
  const r = await request(url, {
    method: init.method ?? 'GET',
    // Cada llamada, en un mensaje distinto de la persona: sin eso, el servidor no da por confirmado ningún cambio.
    headers: {
      ...Object.fromEntries(new Headers(init.headers)),
      host: 'mcp.prueba',
      'x-openwebui-message-id': randomBytes(8).toString('hex'),
    },
    body: init.body,
  });
  return new Response(r.statusCode === 202 ? null : await r.body.text(), {
    status: r.statusCode,
    headers: {'Content-Type': String(r.headers['content-type'] ?? 'application/json')},
  });
}
const clientes = await Promise.all(Array.from({length: 12}, (_, i) => cliente(`u${i}@example.com`)));
const rafaga = async n => {
  const ms = [];
  let hechas = 0;
  const t0 = performance.now();
  await Promise.all(
    clientes.map(async c => {
      while (hechas++ < n) {
        const t = performance.now();
        const r = await c.callTool({name: 'search', arguments: {query: `${uno(PALABRAS)} ${uno(PALABRAS)}`}});
        ms.push(performance.now() - t);
        comprobar(r.structuredContent?.ok, 'ninguna búsqueda falla con carga', () => JSON.stringify(r).slice(0, 300));
      }
    }),
  );
  ms.sort((a, b) => a - b);
  return `${Math.round((ms.length / (performance.now() - t0)) * 1000)} búsquedas/s · p50 ${ms[ms.length >> 1].toFixed(1)} ms · p99 ${ms[Math.floor(ms.length * 0.99)].toFixed(1)} ms`;
};
await rafaga(1000);
const memoria = () => {
  globalThis.gc?.();
  globalThis.gc?.();
  return process.memoryUsage().heapUsed / 1e6;
};
registro.length = 0;
const m0 = memoria();
console.log('  12 personas a la vez: ' + (await rafaga(5000 * VUELTAS)));
registro.length = 0;
const m1 = memoria();
console.log(`  memoria ${m0.toFixed(1)} → ${m1.toFixed(1)} MB`);
if (globalThis.gc) comprobar(m1 - m0 < 8, 'la memoria no crece con el uso', () => `${m0} → ${m1}`);

apartado('leer y guardar a la vez');
{
  bs.demora = 40; // BookStack tarda 40 ms por petición
  const ps = clientes.map((_, i) => bs.pagina('## Datos\n\n| Nombre | Valor |\n| --- | --- |\n', `Compartida ${i}`));
  let seguir = true,
    lecturas = 0;
  const msLeer = [],
    msGuardar = [];
  const usar = async (c, name, args) => (await c.callTool({name, arguments: args})).structuredContent;
  const lectores = clientes.slice(0, 6).map(async c => {
    while (seguir) {
      const t = performance.now(),
        r = await usar(c, 'search', {query: `${uno(PALABRAS)} ${uno(PALABRAS)}`});
      msLeer.push(performance.now() - t);
      lecturas++;
      comprobar(r.ok, 'buscar funciona mientras otros guardan', () => JSON.stringify(r));
    }
  });
  const t0 = performance.now();
  let guardados = 0;
  await Promise.all(
    clientes.slice(6).map(async (c, i) => {
      for (let k = 0; k < 10; k++) {
        const pr = await usar(c, 'propose_page_update', {
          page_id: ps[i].id,
          operations: [{op: 'add_table_row', heading: 'Datos', row: [`k${k}`, 'v']}],
          changelog: {cambio: 'fila'},
        });
        comprobar(pr.ok, 'proponer funciona con carga', () => JSON.stringify(pr));
        if (!pr.ok) continue;
        const t = performance.now(),
          r = await usar(c, 'apply_change', {change_id: pr.data.change_id, confirmed: true});
        msGuardar.push(performance.now() - t);
        comprobar(r.ok, 'guardar en páginas distintas no da conflictos', () => JSON.stringify(r));
        guardados += r.ok;
        const visto = await usar(c, 'read_page', {id: ps[i].id});
        comprobar(visto.ok && visto.data.content.includes(`| k${k} | v |`), 'quien guarda ve su cambio al leer', () =>
          JSON.stringify(visto).slice(0, 400),
        );
      }
    }),
  );
  const total = performance.now() - t0;
  seguir = false;
  await Promise.all(lectores);
  bs.demora = 0;
  const med = xs => xs.sort((a, b) => a - b)[xs.length >> 1].toFixed(0);
  comprobar(
    ps.slice(0, 6).every(p => Array.from({length: 10}, (_, k) => p.markdown.includes(`| k${k} | v |`)).every(Boolean)),
    'están todas las filas guardadas',
    () => ps[0].markdown,
  );
  console.log(
    `  ${guardados} cambios en 6 páginas en ${(total / 1000).toFixed(1)} s (guardar: ${med(msGuardar)} ms) con ${lecturas} búsquedas a la vez (${med(msLeer)} ms)`,
  );
}

apartado('muchas personas escriben a la vez en la misma página');
{
  const p = bs.pagina('## Datos\n\n| Nombre | Valor |\n| --- | --- |\n'),
    antes = bs.escrituras;
  // Todas proponen sobre la misma revisión: solo una puede ganar; las demás deben recibir STALE y repetir.
  let guardadas = 0;
  await Promise.all(
    clientes.map(async (c, i) => {
      for (let intento = 0; intento < 60; intento++) {
        const pr = (
          await c.callTool({
            name: 'propose_page_update',
            arguments: {
              page_id: p.id,
              operations: [{op: 'add_table_row', heading: 'Datos', row: [`fila-${i}`, String(i)]}],
              changelog: {cambio: `fila ${i}`},
            },
          })
        ).structuredContent;
        if (!pr.ok) {
          comprobar(pr.error.retryable, 'proponer solo falla por ocupación', () => JSON.stringify(pr));
          continue;
        }
        const r = (await c.callTool({name: 'apply_change', arguments: {change_id: pr.data.change_id, confirmed: true}}))
          .structuredContent;
        if (r.ok) {
          guardadas++;
          return;
        }
        comprobar(['STALE', 'BUSY'].includes(r.error.code), 'un conflicto se avisa como STALE', () =>
          JSON.stringify(r),
        );
      }
    }),
  );
  const filas = clientes.filter((_, i) => p.markdown.includes(`| fila-${i} | ${i} |`)).length;
  comprobar(
    filas === guardadas && bs.escrituras - antes === guardadas,
    'ningún cambio confirmado se pierde cuando escriben varias personas',
    () => `confirmadas ${guardadas}, presentes ${filas}, escrituras ${bs.escrituras - antes}\n${p.markdown}`,
  );
}
{
  // Todas crean a la vez la misma página en el mismo capítulo nuevo: una página, un capítulo.
  const ps = await Promise.all(
    clientes.map(c =>
      c.callTool({
        name: 'propose_new_page',
        arguments: {name: 'Página común', chapter_name: 'Capítulo 5', create_chapter: true, markdown: 'texto'},
      }),
    ),
  );
  comprobar(
    ps.every(p => p.structuredContent.ok),
    'todas pueden proponer',
    () => JSON.stringify(ps[0]),
  );
  const rs = await Promise.all(
    ps.map((p, i) =>
      clientes[i].callTool({
        name: 'apply_change',
        arguments: {change_id: p.structuredContent.data.change_id, confirmed: true},
      }),
    ),
  );
  const paginas = [...bs.paginas.values()].filter(x => x.name === 'Página común'),
    caps = [...bs.capitulos.values()].filter(x => x.name === 'Capítulo 5');
  comprobar(
    paginas.length === 1 && caps.length === 1 && rs.filter(r => r.structuredContent.ok).length === 1,
    'crear lo mismo a la vez no duplica',
    () =>
      `${paginas.length} páginas, ${caps.length} capítulos: ${rs.map(r => r.structuredContent.error?.code ?? 'ok')}`,
  );
}
for (const c of clientes) await c.close();
await http.close();
await api.close();
await bs.close();
console.log(
  `\n${total - malos}/${total} comprobaciones correctas` +
    (malos ? ` · reglas incumplidas: ${[...fallos].map(([r, n]) => `${r} (${n})`).join('; ')}` : ''),
);
process.exit(malos ? 1 : 0);
