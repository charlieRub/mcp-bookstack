// Token de BookStack por persona: de dónde sale, y la sesión con la que se atiende a cada una.
//
// Orden: cabecera X-BookStack-Token (si se admite) → archivo de tokens, por el correo → token común (si no se exige uno
// personal). Un token presente pero no válido se rechaza: caer al común daría a la persona permisos que no son suyos.
import {createHash} from 'node:crypto';
import {hasUserTokens, parseToken} from './config.mjs';
import {AppError, aborted, writeLog} from './errors.mjs';
import {WikiService} from './service.mjs';
import {WikiStructure, waitFor} from './structure.mjs';
import {readTokensFile, tokensByEmail} from './tokens-file.mjs';
import {IndexViews, loadVisibility} from './user-index.mjs';

export const TOKEN_HEADER = 'x-bookstack-token';
const MAX_SESSIONS = 128;
const SESSION_IDLE_MS = 15 * 60_000;
const VISIBILITY_TTL_MS = 60_000; // lo que tarda en notarse en la búsqueda un permiso retirado; leer lo comprueba siempre
const VISIBILITY_TIMEOUT_MS = 20_000;
// Si BookStack no da abasto al renovarla, la lista anterior sirve un poco más: pasar todos a la vez a su buscador lo
// cargaría más todavía. Es también lo máximo que se alarga el plazo de un permiso retirado.
const VISIBILITY_STALE_MS = 2 * 60_000;
const VISIBILITY_RETRY_MS = 10_000;

/** Archivo {correo: token}. Se relee cuando cambia; si deja de ser válido, no se usa la versión anterior: se rechaza. */
export class UserTokensFile {
  constructor(path) {
    this.path = path;
    this.load(); // un archivo mal puesto se ve al arrancar
  }

  load() {
    const known = this.version;
    this.version = undefined; // si falla, la próxima vez se vuelve a leer entero
    const read = readTokensFile(this.path, {known});
    if (read) this.tokens = tokensByEmail(read.entries);
    this.version = read?.version ?? known;
    return this.tokens;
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
  retryAt = 0;

  constructor({api, config, credential, index, views}) {
    Object.assign(this, {api, config, credential, index, views});
    this.structure = new WikiStructure(api, config);
  }

  /** Páginas que ve esta cuenta, con caché corta. Si no se puede renovar por saturación, la anterior dura un poco más. */
  async visible(signal) {
    const now = Date.now();
    const age = this.visibility ? now - this.visibility.at : Infinity;
    if (age < VISIBILITY_TTL_MS || (now < this.retryAt && age < VISIBILITY_TTL_MS + VISIBILITY_STALE_MS))
      return this.visibility.data;
    try {
      return await waitFor(this.loadVisible(), signal);
    } catch (e) {
      aborted(signal);
      // Solo si BookStack está saturado o no responde. Si rechaza el token, lo que se sabía de él ya no vale.
      if (!e?.retryable) this.visibility = null;
      const {visibility} = this;
      if (!visibility || Date.now() - visibility.at >= VISIBILITY_TTL_MS + VISIBILITY_STALE_MS) throw e;
      this.retryAt = Date.now() + VISIBILITY_RETRY_MS;
      this.views?.report('user_view_stale', e.code, {
        message:
          'No se ha podido renovar qué páginas ve una persona: se usa la lista anterior, dos minutos como mucho.',
        antiguedad_s: Math.round((Date.now() - visibility.at) / 1000),
      });
      return visibility.data;
    }
  }

  /** Una carga a la vez, que no se corta si quien la pidió cancela. */
  loadVisible() {
    if (!this.loading) {
      const {generation} = this;
      const at = Date.now();
      const timeout = AbortSignal.timeout(VISIBILITY_TIMEOUT_MS);
      const load = loadVisibility(this.api, this.config.index_max_pages, timeout)
        .catch(e => {
          throw timeout.aborted ? new AppError('TIMEOUT', 'BookStack tarda en decir qué ve esta persona.', true) : e;
        })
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
    return this.loading;
  }

  /** Vista del índice para esta cuenta, o null si toca usar el buscador de BookStack. */
  async view(signal) {
    if (!this.views) return null;
    try {
      return this.views.for(await this.visible(signal));
    } catch (e) {
      aborted(signal);
      if (e?.code === 'ACCESS_DENIED') throw e; // el token ya no vale
      this.views.report('user_view_degraded', e?.code ?? 'INTERNAL', {
        message: 'No se sabe qué páginas ve una persona: se usa el buscador de BookStack con su token.',
      });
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
    const help = this.config.user_token_help?.trim();
    throw new AppError(
      'USER_TOKEN_REQUIRED',
      `Este servidor necesita el token personal de BookStack de cada persona y no hay ninguno para esta. ${[
        this.file && 'El administrador puede añadirla al archivo de tokens',
        this.config.allow_user_token_header && 'La conexión puede enviar el suyo en la cabecera X-BookStack-Token',
      ]
        .filter(Boolean)
        .join(
          '. ',
        )}. ${help ? `Para conseguirlo: ${help}${/[.!?]$/.test(help) ? '' : '.'} ` : ''}Díselo; no lo intentes con otra herramienta.`,
    );
  }

  fromFile(email) {
    try {
      return this.file.find(email);
    } catch (e) {
      this.audit({event: 'user_tokens_error', motivo: e.reason, message: e.message});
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
