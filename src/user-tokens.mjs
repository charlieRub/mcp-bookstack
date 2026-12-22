// Token de BookStack por persona: de dónde sale, y la sesión con la que se atiende a cada una.
//
// Orden: cabecera X-BookStack-Token (si se admite) → archivo de tokens, por el correo → token común (si no se exige uno
// personal). Un token presente pero no válido se rechaza: caer al común daría a la persona permisos que no son suyos.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {hasUserTokens, normalizeEmail, parseToken} from './config.mjs';
import {AppError, aborted, writeLog} from './errors.mjs';
import {WikiService} from './service.mjs';
import {WikiStructure, waitFor} from './structure.mjs';
import {IndexViews, loadVisibility} from './user-index.mjs';

export const TOKEN_HEADER = 'x-bookstack-token';
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SESSIONS = 128;
const SESSION_IDLE_MS = 15 * 60_000;
const VISIBILITY_TTL_MS = 60_000; // lo que tarda en notarse en la búsqueda un permiso retirado; leer lo comprueba siempre
const VISIBILITY_TIMEOUT_MS = 20_000;

/** Archivo {correo: token}. Se relee cuando cambia; si deja de ser válido, no se usa la versión anterior: se rechaza. */
export class UserTokensFile {
  constructor(path) {
    this.path = path;
    this.load(); // un archivo mal puesto se ve al arrancar
  }

  load() {
    let fd;
    try {
      fd = fs.openSync(this.path, 'r');
      const stat = fs.fstatSync(fd);
      const version = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join();
      if (version === this.version) return this.tokens;
      this.version = undefined;
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (process.platform !== 'win32' && stat.mode & 0o077))
        throw new Error();
      this.tokens = this.parse(JSON.parse(fs.readFileSync(fd, 'utf8')));
      this.version = version;
      return this.tokens;
    } catch (e) {
      this.version = undefined;
      if (e instanceof AppError) throw e;
      throw new AppError('CONFIG', 'No se puede leer BOOKSTACK_USER_TOKENS_FILE: use JSON y permisos 600.');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  parse(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    const tokens = new Map();
    for (const [i, [key, value]] of Object.entries(data).entries()) {
      const email = normalizeEmail(key);
      const pair = [value?.token_id, value?.token_secret];
      const token = parseToken(pair.every(x => typeof x === 'string') ? pair.join(':') : value);
      // Se dice cuál por su posición: el correo es un dato personal y el valor, un secreto.
      if (!/^[^\s@*]+@[^\s@*]+$/.test(email) || !token || tokens.has(email))
        throw new AppError(
          'CONFIG',
          `BOOKSTACK_USER_TOKENS_FILE: la entrada ${i + 1} no es válida o repite un correo. Formato: {"ana@example.com": "id:secreto"}.`,
        );
      tokens.set(email, token);
    }
    return tokens;
  }

  find(email) {
    return this.load().get(email);
  }
}

/** Una cuenta de BookStack: su cliente y lo que se ha leído con ella (estructura y páginas visibles). */
class UserSession {
  visibility = null;
  loading = null;
  generation = 0;

  constructor({api, config, credential, index, views}) {
    Object.assign(this, {api, config, credential, index, views});
    this.structure = new WikiStructure(api, config);
  }

  /** Páginas que ve esta cuenta, con caché corta. Una carga a la vez, que no se corta si quien la pidió cancela. */
  visible(signal) {
    if (this.visibility && Date.now() - this.visibility.at < VISIBILITY_TTL_MS) return this.visibility.data;
    if (!this.loading) {
      const {generation} = this;
      const at = Date.now();
      const load = loadVisibility(this.api, this.config.index_max_pages, AbortSignal.timeout(VISIBILITY_TIMEOUT_MS))
        .then(data => {
          if (generation === this.generation) this.visibility = {at, data};
          return data;
        })
        .finally(() => {
          if (this.loading === load) this.loading = null;
        });
      load.catch(() => {});
      this.loading = load;
    }
    return waitFor(this.loading, signal);
  }

  /** Vista del índice para esta cuenta, o null si toca usar el buscador de BookStack. */
  async view(signal) {
    if (!this.views) return null;
    try {
      return this.views.for(await this.visible(signal));
    } catch (e) {
      aborted(signal);
      if (e?.code === 'ACCESS_DENIED') throw e; // el token ya no vale
      return null;
    }
  }

  /** Lo que hace falta para una petición. */
  async open(signal, useIndex) {
    const view = useIndex ? await this.view(signal) : null;
    const structure = new WikiStructure(this.api, this.config, view, this.structure.tree);
    return {
      api: this.api,
      index: view,
      structure,
      service: new WikiService(this.api, this.config, view, structure),
      credential: this.credential,
      writeIndex: this.writeIndex(view),
    };
  }

  /** El índice, visto desde la escritura: busca en la vista, y lo guardado se relee con el token del índice. */
  writeIndex(view) {
    const changed = () => {
      this.generation++;
      this.visibility = null;
      this.loading = null;
    };
    return {
      pagesWith: (...args) => view?.pagesWith(...args) ?? [],
      upsertChapter: changed,
      upsertPage: page => {
        changed();
        void this.index?.rereadPage(page.id);
      },
      removePage: id => {
        changed();
        this.index?.removePage(id);
      },
    };
  }
}

/** Sesiones por persona, compartidas por todas las peticiones. */
export class UserSessions {
  sessions = new Map(); // huella del token → {session, used}, de la menos a la más reciente

  constructor(config, {api, index, audit = writeLog, now = Date.now} = {}) {
    Object.assign(this, {config, api, index, audit, now});
    this.file = config.user_tokens_file ? new UserTokensFile(config.user_tokens_file) : null;
    this.views = index && hasUserTokens(config) ? new IndexViews(index) : null;
  }

  /** Token de quien hace la petición y de dónde sale; null si le toca el común. */
  tokenFor(header, email) {
    if (this.config.allow_user_token_header && header) {
      const token = parseToken(header);
      if (token) return {token, source: 'cabecera'};
      throw new AppError(
        'INVALID_USER_TOKEN',
        'El token personal de BookStack que envía el cliente no tiene el formato <token_id>:<token_secret>. Dile a la persona que lo revise en la configuración de la conexión.',
      );
    }
    const token = this.file && email ? this.fromFile(email) : null;
    if (token) return {token, source: 'archivo'};
    if (!this.config.require_user_token) return null;
    throw new AppError(
      'USER_TOKEN_REQUIRED',
      `Este servidor necesita el token personal de BookStack de cada persona y no hay ninguno para esta. ${[
        this.file && 'El administrador puede añadirla al archivo de tokens',
        this.config.allow_user_token_header && 'La conexión puede enviar el suyo en la cabecera X-BookStack-Token',
      ]
        .filter(Boolean)
        .join('. ')}. Díselo; no lo intentes con otra herramienta.`,
    );
  }

  fromFile(email) {
    try {
      return this.file.find(email);
    } catch (e) {
      this.audit({event: 'user_tokens_error', message: e.message});
      throw new AppError(
        'USER_TOKENS_UNAVAILABLE',
        'No se puede comprobar qué token de BookStack corresponde a esta persona: el administrador debe revisar el archivo de tokens (el registro dice el motivo).',
        true,
      );
    }
  }

  /** Sesión de quien hace la petición, y source; null si le toca el token común. */
  resolve(header, email) {
    const found = this.tokenFor(header, email);
    if (!found) return null;
    const {token, source} = found;
    const now = this.now();
    const credential = createHash('sha256').update(`${token.token_id}:${token.token_secret}`).digest('hex');
    for (const [key, s] of this.sessions) if (now - s.used > SESSION_IDLE_MS) this.sessions.delete(key);
    const session =
      this.sessions.get(credential)?.session ??
      new UserSession({
        api: this.api.withToken(token),
        config: this.config,
        credential,
        index: this.index,
        views: this.views,
      });
    this.sessions.delete(credential); // reinsertar la deja como la más reciente
    this.sessions.set(credential, {session, used: now});
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return {session, source};
  }
}
