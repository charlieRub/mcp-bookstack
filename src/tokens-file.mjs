// Archivo de tokens por persona, {correo: "id:secreto"}: leerlo, comprobarlo y sustituirlo de una vez.
// Lo usan el servidor (user-tokens.mjs) y la orden «tokens» (tokens-cli.mjs), así que los dos aceptan lo mismo.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {normalizeEmail, parseToken} from './config.mjs';
import {AppError} from './errors.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const FORMAT = '{"ana@example.com": "id:secreto"}';
const EMAIL = /^[^\s@*]+@[^\s@*]+$/;

/** Error que dice qué arreglar. Nunca cita el contenido: puede ser un secreto. */
const fail = (reason, message) =>
  Object.assign(new AppError('CONFIG', `BOOKSTACK_USER_TOKENS_FILE: ${message}`), {reason});

const versionOf = s => [s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join();
/** ¿Puede leerlo alguien más que su dueño? En Windows los permisos no se expresan así. */
const isOpen = stat => process.platform !== 'win32' && Boolean(stat.mode & 0o077);
const modeOf = stat => (stat.mode & 0o777).toString(8).padStart(3, '0');

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    // Del mensaje de V8 solo se toma el número de línea: el resto cita un trozo del archivo.
    const line = /\(line (\d+) column \d+\)$/.exec(e.message)?.[1];
    throw fail('JSON', `el contenido no es JSON válido${line ? ` (línea ${line})` : ''}. Formato: ${FORMAT}.`);
  }
}

/**
 * Lee el archivo. Permisos y contenido se miran sobre el mismo descriptor abierto. Devuelve null si su versión es known.
 * anyMode: no exige permisos 600 (la orden «tokens» lo usa para poder corregirlos); el resultado dice si estaba abierto.
 */
export function readTokensFile(file, {known, anyMode = false} = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const version = versionOf(stat);
    if (version === known) return null;
    if (!stat.isFile()) throw fail('NOT_A_FILE', `«${file}» no es un archivo.`);
    if (stat.size > MAX_FILE_BYTES) throw fail('TOO_LARGE', 'el archivo pasa de 1 MB.');
    const open = isOpen(stat);
    if (open && !anyMode)
      throw fail(
        'PERMISSIONS',
        `permisos demasiado abiertos (${modeOf(stat)}): lleva secretos y necesita permisos 600 (chmod 600 «${file}»).`,
      );
    const text = fs.readFileSync(fd, 'utf8');
    const data = parseJson(text);
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw fail('FORMAT', `debe ser un objeto JSON. Formato: ${FORMAT}.`);
    return {version, stat, open, mode: modeOf(stat), data, entries: entriesOf(text, data)};
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR')
      throw fail(
        'ENOENT',
        `el archivo no existe: «${file}». Con Docker, la ruta es la de dentro del contenedor: comprueba qué hay montado en esa carpeta, o créalo con «tokens set».`,
      );
    if (e.code === 'EACCES' || e.code === 'EPERM')
      throw fail(
        'UNREADABLE',
        `«${file}» existe, pero este proceso no puede leerlo: debe pertenecer al usuario que ejecuta el servidor (en la imagen de Docker, UID 1000).`,
      );
    throw fail('UNREADABLE', `no se puede leer «${file}» (${e.code ?? 'error'}).`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Claves del primer nivel de un texto JSON ya validado, también las repetidas: JSON.parse solo conserva la última. */
export function topLevelKeys(text) {
  const keys = [];
  let depth = 0;
  let previous = '';
  for (const [token] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]/g)) {
    if (token === '}' || token === ']') depth--;
    else if (token[0] === '"' && depth === 1 && (previous === '{' || previous === ',')) keys.push(JSON.parse(token));
    else if (token === '{' || token === '[') depth++;
    previous = token;
  }
  return keys;
}

/** Entradas en el orden en que están escritas: {n, key, email, token, repeated}. email y token son null si no son válidos. */
function entriesOf(text, data) {
  const seen = new Set();
  return topLevelKeys(text).map((key, i) => {
    const value = data[key];
    const pair = [value?.token_id, value?.token_secret];
    const normalized = normalizeEmail(key);
    const email = EMAIL.test(normalized) ? normalized : null;
    const repeated = email !== null && seen.has(email);
    seen.add(email);
    const token = parseToken(pair.every(x => typeof x === 'string') ? pair.join(':') : value);
    return {n: i + 1, key, email, token, repeated};
  });
}

/** Correo → token, para el servidor. Una sola entrada mala lo invalida: no se adivina qué quiso decir quien lo escribió. */
export function tokensByEmail(entries) {
  const bad = entries.find(e => !e.email || !e.token || e.repeated);
  // Se dice cuál por su posición: el correo es un dato personal y el valor, un secreto.
  if (bad)
    throw fail(
      'ENTRY',
      `la entrada ${bad.n} ${bad.repeated ? 'repite el correo de otra' : `no es válida. Formato: ${FORMAT}`}. Para ver cuál es: «tokens check».`,
    );
  return new Map(entries.map(e => [e.email, e.token]));
}

/**
 * Sustituye el archivo de una vez: se escribe otro en la misma carpeta, con permisos 600, y se renombra encima. El
 * servidor ve el anterior o el nuevo, nunca uno a medias. previous: lo leído antes, o null si no existía; si alguien lo ha
 * cambiado entretanto, no se pisa.
 */
export function replaceTokensFile(file, data, previous) {
  let tmp;
  let fd;
  try {
    const target = previous ? fs.realpathSync(file) : file; // si es un enlace, se cambia su destino y no el enlace
    const dir = path.dirname(target);
    const uid = process.getuid?.();
    // Quien administra puede ejecutarlo como root: el archivo debe seguir siendo de quien lo lee.
    const owner = previous?.stat ?? (uid === 0 ? fs.statSync(dir) : null);
    const name = path.join(dir, `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
    fd = fs.openSync(name, 'wx', 0o600);
    tmp = name;
    fs.fchmodSync(fd, 0o600); // la máscara del proceso (umask) puede haberlos cambiado
    if (uid !== undefined && owner && owner.uid !== uid) fs.fchownSync(fd, owner.uid, owner.gid);
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const current = fs.statSync(target, {throwIfNoEntry: false});
    if ((current && versionOf(current)) !== previous?.version)
      throw fail('CONFLICT', 'otra persona lo ha cambiado a la vez. No se ha guardado nada: repite la orden.');
    fs.renameSync(tmp, target);
    tmp = undefined;
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (e.code === 'EBUSY')
      throw fail('BUSY', 'está montado como archivo suelto y no se puede sustituir: monta su carpeta (p. ej. /data).');
    if (e.code === 'ENOENT') throw fail('ENOENT', `no existe la carpeta «${path.dirname(file)}».`);
    throw fail(
      'UNWRITABLE',
      `no se puede escribir en «${path.dirname(file)}» (${e.code ?? 'error'}): revisa el dueño y los permisos de la carpeta. El archivo anterior sigue igual.`,
    );
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (tmp) fs.rmSync(tmp, {force: true});
  }
}
