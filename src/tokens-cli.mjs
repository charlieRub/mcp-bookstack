// Orden «tokens»: altas, bajas y comprobación del archivo de tokens por persona, sin editar JSON a mano.
//   docker compose exec mcp-bookstack node src/cli.mjs tokens check
// Nunca escribe un secreto en la pantalla, ni siquiera el que se acaba de teclear mal.
import fs from 'node:fs';
import readline from 'node:readline';
import {Writable} from 'node:stream';
import {parseArgs} from 'node:util';
import {BookStackApi} from './bookstack-api.mjs';
import {loadConfig, normalizeEmail, parseToken, readConfigFile} from './config.mjs';
import {AppError, publicError} from './errors.mjs';
import {readTokensFile, replaceTokensFile} from './tokens-file.mjs';

const VARIABLE = 'BOOKSTACK_USER_TOKENS_FILE';
const DEFAULT_DIR = '/data';
const DEFAULT_FILE = `${DEFAULT_DIR}/user-tokens.json`;
const MAX_LINE = 4096;

const USAGE = `Uso: node src/cli.mjs tokens <orden> [--file <ruta>]

  set <correo> [--token <id:secreto>] [--no-verify]
                    Da de alta a una persona o cambia su token. Sin --token lo pide sin mostrarlo, o lee la
                    primera línea de la entrada (con --token queda en el historial de la terminal). Lo prueba
                    contra BookStack antes de guardarlo, salvo con --no-verify.
  remove <correo>   Quita a una persona.
  list              Correos y principio del ID de su token.
  check             Revisa el archivo y prueba cada token contra BookStack. Termina con 1 si algo falla.

Archivo: --file, ${VARIABLE} o ${DEFAULT_FILE}. El servidor aplica los cambios sin reiniciar.
`;

const OPTIONS = {
  set: {token: {type: 'string'}, 'no-verify': {type: 'boolean'}},
  remove: {},
  list: {},
  check: {},
};

const fail = message => {
  throw new AppError('TOKENS', message);
};

// Lo que se enseña de cada resultado. Las claves son AppError.reason de bookstack-api.mjs.
const STATES = {
  TOKEN_REVOKED: ['REVOCADO', 'BookStack no lo reconoce: está borrado, ha cambiado o está mal copiado.'],
  TOKEN_EXPIRED: ['CADUCADO', 'Ha caducado: amplía su fecha en BookStack o crea otro.'],
  NO_API_PERMISSION: [
    'SIN_PERMISO_API',
    'El rol de esa cuenta no tiene «API de sistema de acceso» (Access system API) en BookStack.',
  ],
};

/** Prueba un token con una lectura mínima. */
async function probe(api, token, options) {
  try {
    const {total} = await api.withToken(token).get('books', {count: 1}, options);
    if (Number.isInteger(total)) return {state: 'OK', books: total};
    return {state: 'ERROR', detail: 'BookStack no ha respondido lo esperado: revisa BOOKSTACK_URL.'};
  } catch (e) {
    const [state, detail] = STATES[e?.reason] ?? ['ERROR', publicError(e).message];
    return {state, detail};
  }
}

/** Texto del archivo en una terminal: sin controles ni marcas invisibles. */
const printable = text => text.replace(/\p{C}/gu, '?');
const idPrefix = token => `${token.token_id.slice(0, 4)}…`;
// Una clave que no es un correo no se enseña: puede ser un token puesto en el sitio del correo.
const nameOf = entry => (entry.email ? printable(entry.email) : `(entrada ${entry.n})`);

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  return rows.map(r => r.map((cell, i) => cell.padEnd(widths[i])).join(' | ')).join('\n') + '\n';
}

function readArgs([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) return {command: null};
  let parsed;
  try {
    parsed = parseArgs({args, options: {file: {type: 'string'}, ...OPTIONS[command]}, allowPositionals: true});
  } catch {
    fail(`Opciones no válidas para «tokens ${command}».\n\n${USAGE}`); // sin citarlas: una puede ser un secreto
  }
  const {values, positionals} = parsed;
  const wanted = command === 'set' || command === 'remove' ? 1 : 0;
  if (positionals.length !== wanted)
    fail(
      wanted
        ? `«tokens ${command}» necesita un correo y nada más${command === 'set' ? '; el token va en --token o por la entrada' : ''}.`
        : `«tokens ${command}» no lleva argumentos.`,
    );
  const email = wanted ? normalizeEmail(positionals[0]) : undefined;
  if (wanted && (positionals[0].length > 200 || !/^[^\s@*:\p{C}]+@[^\s@*:\p{C}]+$/u.test(email)))
    fail('Ese correo no es válido. Ejemplo: tokens set ana@example.com');
  return {command, email, values};
}

function resolveFile(values, env) {
  const configured =
    env[VARIABLE] || (env.BOOKSTACK_CONFIG_FILE && readConfigFile(env.BOOKSTACK_CONFIG_FILE).user_tokens_file);
  const file = values.file || configured || (fs.existsSync(DEFAULT_DIR) ? DEFAULT_FILE : null);
  if (!file) fail(`Falta la ruta del archivo: usa --file <ruta> o define ${VARIABLE}.`);
  return {file, configured};
}

/** Cliente de BookStack con los ajustes del servidor. El token común no hace falta: cada prueba usa el de su persona. */
function connect(env, file) {
  try {
    const config = loadConfig({...env, [VARIABLE]: file, BOOKSTACK_REQUIRE_USER_TOKEN: 'true'});
    return new BookStackApi(config);
  } catch (e) {
    return fail(`No se puede probar contra BookStack. ${publicError(e).message}`);
  }
}

/** El archivo, o null si aún no existe. */
function readIfExists(file) {
  try {
    return readTokensFile(file, {anyMode: true});
  } catch (e) {
    if (e.reason === 'ENOENT') return null;
    throw e;
  }
}

/** Pide el token en una terminal sin mostrar lo que se teclea. */
function askSecret({stdin, stderr}) {
  const hidden = new Writable({write: (_chunk, _encoding, done) => done()});
  const rl = readline.createInterface({input: stdin, output: hidden, terminal: true, historySize: 0});
  stderr.write('Token de BookStack (id:secreto; no se muestra): ');
  return new Promise((resolve, reject) => {
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => {
      stderr.write('\n');
      reject(new AppError('TOKENS', 'Cancelado: no se ha guardado nada.'));
    });
    rl.question('', answer => {
      resolve(answer);
      rl.close();
    });
  });
}

async function firstLine(stdin) {
  let text = '';
  stdin.setEncoding('utf8');
  for await (const chunk of stdin) {
    text += chunk;
    if (text.includes('\n') || text.length > MAX_LINE) break;
  }
  return text.split('\n', 1)[0];
}

async function readToken(values, io) {
  const text = values.token ?? (await (io.stdin.isTTY ? askSecret(io) : firstLine(io.stdin)));
  return (
    parseToken(text.trim()) ??
    fail(
      'El token no tiene la forma <id>:<secreto>, sin espacios. Copia los dos valores que da BookStack al crearlo. No se ha guardado nada.',
    )
  );
}

/** Correos repetidos: no se sabe qué token vale, así que no se guarda encima hasta que se resuelva. */
function rejectRepeated(entries) {
  const repeated = [...new Set(entries.filter(e => e.repeated).map(nameOf))];
  if (repeated.length)
    fail(
      `El archivo repite el correo ${repeated.join(', ')} y no se sabe qué token vale. Quítalo con «tokens remove» y vuelve a darlo de alta. No se ha guardado nada.`,
    );
}

/** Avisos tras guardar: permisos que se han corregido, entradas que siguen mal y un archivo que el servidor no lee. */
function notes({stderr}, {previous, remaining, file, configured}) {
  if (previous?.open) stderr.write(`Aviso: el archivo tenía permisos ${previous.mode}; ahora son 600.\n`);
  if (remaining.some(e => !e.email || !e.token))
    stderr.write(
      'Aviso: quedan entradas no válidas y el servidor rechaza el archivo entero. Míralas con «tokens check».\n',
    );
  if (file !== configured)
    stderr.write(
      `Aviso: el servidor solo usa este archivo si ${VARIABLE}=${file} (ahora no es así en este entorno).\n`,
    );
}

async function setToken({email, values, file, configured}, io) {
  rejectRepeated(readIfExists(file)?.entries ?? []); // antes de pedir nada
  const token = await readToken(values, io);
  let books = '';
  if (!values['no-verify']) {
    const api = connect(io.env, file);
    try {
      const r = await probe(api, token);
      if (r.state !== 'OK')
        fail(
          `${r.state}: ${r.detail} No se ha guardado nada.${r.state === 'ERROR' ? ' Para guardarlo sin probarlo: --no-verify.' : ''}`,
        );
      books = `; ve ${r.books} ${r.books === 1 ? 'libro' : 'libros'}`;
    } finally {
      await api.close();
    }
  }
  // Se relee: entre pedir el token y probarlo puede haber pasado un rato.
  const previous = readIfExists(file);
  const entries = previous?.entries ?? [];
  rejectRepeated(entries);
  const others = entries.filter(e => e.email !== email);
  const data = Object.fromEntries([
    ...others.map(e => [e.key, previous.data[e.key]]),
    [email, `${token.token_id}:${token.token_secret}`],
  ]);
  replaceTokensFile(file, data, previous);
  const done = others.length < entries.length ? 'Token cambiado' : 'Alta hecha';
  io.stdout.write(`${done}: ${email} (${idPrefix(token)}${books}${values['no-verify'] ? '; sin probar' : ''}).\n`);
  notes(io, {previous, remaining: others, file, configured});
  return 0;
}

async function removeToken({email, file, configured}, io) {
  const previous = readTokensFile(file, {anyMode: true});
  const others = previous.entries.filter(e => e.email !== email);
  if (others.length === previous.entries.length) fail(`${email} no está en el archivo.`);
  rejectRepeated(others);
  replaceTokensFile(file, Object.fromEntries(others.map(e => [e.key, previous.data[e.key]])), previous);
  io.stdout.write(`Baja hecha: ${email}. Si ya no debe usar la API, borra también su token en BookStack.\n`);
  if (/^\s*false\s*$/i.test(io.env.BOOKSTACK_REQUIRE_USER_TOKEN ?? ''))
    io.stderr.write('Aviso: con BOOKSTACK_REQUIRE_USER_TOKEN=false, esta persona pasa a usar el token común.\n');
  notes(io, {previous, remaining: others, file, configured});
  return 0;
}

async function listTokens({file}, io) {
  const {entries, open, mode} = readTokensFile(file, {anyMode: true});
  const rows = entries.map(e => [
    nameOf(e),
    e.repeated ? '(correo repetido)' : e.token ? idPrefix(e.token) : '(no válido)',
  ]);
  io.stdout.write(rows.length ? table([['correo', 'token_id'], ...rows]) : 'No hay nadie en el archivo.\n');
  if (open) io.stderr.write(`Aviso: permisos ${mode}; el servidor exige 600.\n`);
  return 0;
}

async function checkTokens({file}, io) {
  const {entries, open, mode} = readTokensFile(file, {anyMode: true});
  const problems = [];
  if (open) problems.push(`permisos ${mode}: el servidor exige 600 (chmod 600 «${file}»).`);
  const repeated = new Set(entries.filter(e => e.repeated).map(e => e.email));
  const results = new Map(); // entrada → resultado
  const pending = [];
  for (const e of entries) {
    if (!e.email) results.set(e, {state: 'ERROR', detail: 'la clave no es un correo.'});
    else if (repeated.has(e.email)) results.set(e, {state: 'ERROR', detail: `correo repetido (entrada ${e.n}).`});
    else if (!e.token) results.set(e, {state: 'ERROR', detail: 'el valor no tiene la forma "id:secreto".'});
    else pending.push(e);
  }
  if (pending.length) {
    const api = connect(io.env, file);
    // Las esperas de «background» (cupo de BookStack por minuto) no mantienen vivo el proceso por sí solas.
    const alive = setInterval(() => {}, 1000);
    try {
      // Como el indexado: de pocas en pocas y sin agotar el cupo de BookStack, que comparte con quien esté preguntando.
      await Promise.all(pending.map(async e => results.set(e, await probe(api, e.token, {background: true}))));
    } finally {
      clearInterval(alive);
      await api.close();
    }
  }
  const rows = entries.map(e => [nameOf(e), results.get(e).state, String(results.get(e).books ?? '—')]);
  io.stdout.write(
    rows.length ? table([['correo', 'estado', 'libros_visibles'], ...rows]) : 'No hay nadie en el archivo.\n',
  );
  for (const e of entries) if (results.get(e).detail) problems.push(`${nameOf(e)}: ${results.get(e).detail}`);
  for (const p of problems) io.stderr.write(`- ${p}\n`);
  return problems.length ? 1 : 0;
}

const COMMANDS = {set: setToken, remove: removeToken, list: listTokens, check: checkTokens};

/** Ejecuta la orden y devuelve el código de salida. */
export async function runTokens(args, {env = process.env, stdin, stdout, stderr} = {}) {
  const io = {
    env,
    stdin: stdin ?? process.stdin,
    stdout: stdout ?? process.stdout,
    stderr: stderr ?? process.stderr,
  };
  try {
    if (!args.length || ['help', '--help', '-h'].includes(args[0]))
      return (io.stdout.write(USAGE), args.length ? 0 : 1);
    const {command, email, values} = readArgs(args);
    if (!command) fail(`Orden desconocida.\n\n${USAGE}`);
    return await COMMANDS[command]({email, values, ...resolveFile(values, env)}, io);
  } catch (e) {
    io.stderr.write(`Error: ${publicError(e).message}\n`);
    return 1;
  }
}
