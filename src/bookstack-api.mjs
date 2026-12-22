// Cliente de la API de BookStack: rutas permitidas, límites, cancelación y errores sin datos internos.
import fs from 'node:fs';
import {rootCertificates} from 'node:tls';
import {setTimeout as sleep} from 'node:timers/promises';
import {fetch as secureFetch, Agent, FormData, ProxyAgent} from 'undici';
import {AppError, aborted} from './errors.mjs';

// Lista cerrada de rutas de lectura. `image-gallery/url/data` queda fuera a propósito: en BookStack v26.09
// devuelve imágenes de páginas que el token no puede ver (comprobado en el laboratorio).
const READ_ROUTES =
  /^(?:(?:books|chapters|pages|shelves)(?:\/[1-9]\d*(?:\/export\/(?:markdown|plaintext|html))?)?|search(?:\/book\/[1-9]\d*)?|image-gallery(?:\/[1-9]\d*(?:\/data)?)?)$/;
// Escritura: crear o actualizar páginas/capítulos/libros/estantes/capturas. DELETE solo páginas y solo si allow_delete=true.
const WRITE_ROUTES = {
  POST: /^(?:pages|chapters|books|shelves|image-gallery)$/,
  PUT: /^(?:pages|chapters|shelves)\/[1-9]\d*$/,
  DELETE: /^pages\/[1-9]\d*$/,
};

const ERROR_CODES = {
  401: 'UNAUTHENTICATED',
  403: 'ACCESS_DENIED',
  404: 'NOT_FOUND',
  422: 'INVALID',
  429: 'RATE_LIMITED',
};
const errorCodeFor = status => ERROR_CODES[status] ?? (status >= 500 ? 'UPSTREAM_ERROR' : 'REJECTED');
const TRANSIENT_STATUSES = [429, 502, 503, 504];
const MAX_ERROR_BYTES = 8192;

// BookStack traduce sus errores a su idioma (unos 40). En todos, el de una cuenta sin acceso a la API nombra la «API» y el de
// un token caducado no; estas son las raíces con las que cada idioma dice que ha caducado (lang/*/errors.php, v26.09).
const EXPIRED =
  /expir|caduca|abgelaufen|scaduto|verlopen|wygas|vyprš|istek|истек|закінчився|не е валиден|udløbet|utløpt|löpt ut|vanhentunut|aegunud|izbeidzies|baigė galioti|lejárt|pretečen|útrunnin|dod i ben|kedaluwarsa|doldu|tugagan|hết hạn|λήξει|期限切れ|过期|過期|만료|หมดอายุ|समाप्त|انتهت|منقضی/iu;
/** Motivo de un 403 según el cuerpo de la respuesta, que nunca se copia a ningún sitio. undefined si no se reconoce. */
export function forbiddenReason(body) {
  let message;
  try {
    message = JSON.parse(body)?.error?.message;
  } catch {
    return undefined; // no es de BookStack: un proxy o un cortafuegos
  }
  if (typeof message !== 'string' || !message) return undefined;
  if (/API/.test(message)) return 'NO_API_PERMISSION';
  return EXPIRED.test(message) ? 'TOKEN_EXPIRED' : 'FORBIDDEN';
}

/**
 * Reparte las peticiones simultáneas a BookStack. Las personas van primero: el indexado («fondo») solo avanza si nadie
 * espera, y deja siempre una plaza libre. Las colas son cancelables, y la de las personas está acotada.
 */
export class Limiter {
  active = 0;
  activeBackground = 0;
  queue = [];
  backgroundQueue = [];

  constructor(max, capacity) {
    this.max = max;
    this.maxBackground = Math.max(1, max - 1);
    this.capacity = capacity;
  }

  async run(fn, signal, background = false) {
    aborted(signal);
    if (!this.tryAcquire(background)) await this.waitForSlot(signal, background); // quien termina asigna la plaza
    try {
      aborted(signal);
      return await fn();
    } finally {
      this.active--;
      if (background) this.activeBackground--;
      this.dispatchQueued();
    }
  }

  tryAcquire(background) {
    if (this.active >= this.max || (background && (this.activeBackground >= this.maxBackground || this.queue.length)))
      return false;
    this.active++;
    if (background) this.activeBackground++;
    return true;
  }

  dispatchQueued() {
    while (this.queue.length && this.tryAcquire(false)) this.queue.shift()();
    while (this.backgroundQueue.length && this.tryAcquire(true)) this.backgroundQueue.shift()();
  }

  waitForSlot(signal, background) {
    const waiting = background ? this.backgroundQueue : this.queue;
    if (!background && waiting.length >= this.capacity)
      throw new AppError('BUSY', 'Cola de consultas llena; reintente más tarde.', true);
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        const i = waiting.indexOf(grant);
        if (i >= 0) waiting.splice(i, 1);
        reject(new AppError('CANCELLED', 'Operación cancelada.'));
      };
      signal?.addEventListener('abort', cancel, {once: true});
      waiting.push(grant);
    });
  }
}

const MINUTE_MS = 60000;
/**
 * BookStack limita las peticiones por minuto de cada dirección de origen (180 por defecto): el cupo es de todas las personas
 * juntas, tengan o no su propio token. Cuando queda menos de un tercio del cupo,
 * el indexado se detiene hasta el minuto siguiente: lo que queda es para las personas.
 */
export class RateLimitBudget {
  pausedUntil = 0;

  update(headers, status, now = Date.now()) {
    const limit = Number(headers.get('x-ratelimit-limit')),
      remaining = Number(headers.get('x-ratelimit-remaining') ?? NaN);
    if (status === 429)
      this.pausedUntil = Math.max(this.pausedUntil, now + retryDelay(headers.get('retry-after') ?? '60', 0, now));
    else if (limit > 0 && remaining < limit / 3 && this.pausedUntil <= now) this.pausedUntil = now + MINUTE_MS;
  }

  async wait(signal) {
    while (this.pausedUntil > Date.now()) await sleep(this.pausedUntil - Date.now(), undefined, {signal, ref: false});
  }
}

/** Espera antes de reintentar: Retry-After (segundos o fecha) o exponencial desde 200 ms. */
export function retryDelay(header, attempt, now = Date.now()) {
  const value = String(header ?? '').trim();
  const segundos = Number(value);
  const ms = !value ? NaN : Number.isFinite(segundos) ? segundos * 1000 : Date.parse(value) - now;
  return Math.min(120001, Math.max(0, Number.isFinite(ms) ? ms : 200 * 2 ** attempt));
}

/** Conexiones con TLS 1.3 verificado, CA propia opcional y proxy CONNECT opcional. */
function createDispatcher({bookstack_ca_file, proxy_url, proxy_authorization}) {
  const tls = {minVersion: 'TLSv1.3', rejectUnauthorized: true};
  const targetTls = {...tls};
  if (bookstack_ca_file) {
    try {
      targetTls.ca = fs.readFileSync(bookstack_ca_file);
    } catch {
      throw new AppError('CONFIG', 'No se pudo cargar la CA de BookStack.');
    }
  }
  if (!proxy_url) return new Agent({connect: targetTls});
  return new ProxyAgent({
    uri: proxy_url,
    ...(proxy_authorization ? {token: proxy_authorization} : {}),
    requestTls: targetTls,
    proxyTls: tls,
  });
}

/** Para embeddings y reordenación: con CA propia, se acepta además de las públicas (pueden estar dentro o fuera). */
export function auxiliaryFetch({bookstack_ca_file}) {
  if (!bookstack_ca_file) return (...args) => fetch(...args);
  const dispatcher = new Agent({connect: {ca: [...rootCertificates, fs.readFileSync(bookstack_ca_file, 'utf8')]}});
  return (url, options) => secureFetch(url, {...options, dispatcher});
}

/** Lee el cuerpo cortando en cuanto supera el máximo, aunque Content-Length falte o mienta. */
export async function readBody(response, maxBytes, signal, what = 'BookStack') {
  const tooLarge = () => new AppError('RESPONSE_TOO_LARGE', `Respuesta de ${what} demasiado grande.`);
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (;;) {
      aborted(signal);
      const {done, value} = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError('BAD_RESPONSE', 'BookStack devolvió JSON inválido.');
  }
}

/** Traduce el fallo de red a algo que se pueda arreglar. Solo mira el código del error: nunca copia su texto. */
function networkFailureReason(error) {
  const code = String(error?.cause?.code ?? error?.code ?? '');
  if (/CERT|SELF_SIGNED|UNABLE_TO_|ISSUER/.test(code))
    return 'su certificado no es de confianza. Revisa BOOKSTACK_CA_FILE (¿ha cambiado la CA o ha caducado?).';
  if (/SSL|TLS|EPROTO/.test(code)) return 'no admite TLS 1.3 o la conexión segura falló.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'su nombre no se resuelve. Revisa BOOKSTACK_URL y el DNS.';
  if (code === 'ECONNREFUSED')
    return 'el servidor rechaza la conexión. Revisa el puerto y que BookStack esté en marcha.';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
    return 'no responde. Revisa el firewall.';
  return 'la conexión falló. Las redirecciones están bloqueadas: BOOKSTACK_URL debe ser la dirección final.';
}

export class BookStackApi {
  personal = false; // true: va con el token de una persona, no con el común

  constructor(config, {fetchImpl} = {}) {
    this.config = config;
    this.dispatcher = fetchImpl ? undefined : createDispatcher(config);
    this.fetch = fetchImpl ?? ((url, options) => secureFetch(url, {...options, dispatcher: this.dispatcher}));
    this.limiter = new Limiter(config.concurrency, config.max_queue);
    this.budget = new RateLimitBudget();
  }

  /**
   * El mismo cliente con el token de una persona. Comparte las conexiones, el límite de peticiones simultáneas y el cupo de
   * BookStack; la credencial va en cada petición, así que no pasa de una persona a otra. No hay que cerrarlo.
   */
  withToken({token_id, token_secret}) {
    const own = new BookStackApi({...this.config, token_id, token_secret}, {fetchImpl: this.fetch});
    return Object.assign(own, {limiter: this.limiter, budget: this.budget, personal: true});
  }

  /** Error por una respuesta de BookStack. Con un token personal dice de quién es el permiso que falta. body: solo para un 403. */
  rejected(status, action, {retryable = false, body} = {}) {
    const reason = status === 401 ? 'TOKEN_REVOKED' : status === 403 ? forbiddenReason(body) : undefined;
    const error = (code, message) => Object.assign(new AppError(code, message, retryable), {reason});
    if (this.personal && status === 401)
      return error(
        'ACCESS_DENIED',
        'BookStack no acepta el token personal de esta persona: está revocado, ha cambiado o está mal copiado. Díselo para que ponga uno vigente o lo pida al administrador.',
      );
    if (status !== 403) return error(errorCodeFor(status), `BookStack rechazó la ${action} (HTTP ${status}).`);
    const whose = this.personal ? 'de esta persona' : 'del servidor';
    const why = {
      TOKEN_EXPIRED: `el token de BookStack ${whose} ha caducado. Hace falta uno nuevo: díselo para que lo pida al administrador.`,
      NO_API_PERMISSION: `la cuenta ${whose} no tiene en BookStack el permiso «API de sistema de acceso» (Access system API). Díselo para que lo pida al administrador.`,
      FORBIDDEN: `la cuenta ${whose} no tiene permiso para esto en BookStack.`,
    }[reason];
    if (why) return error('ACCESS_DENIED', `BookStack rechazó la ${action} (HTTP 403): ${why}`);
    return error(
      'ACCESS_DENIED',
      this.personal
        ? `BookStack rechazó la ${action} (HTTP 403): la cuenta de esta persona no tiene permiso, o su token ha caducado.`
        : `BookStack rechazó la ${action} (HTTP 403).`,
    );
  }

  async close() {
    await this.dispatcher?.close();
  }

  headers(accept) {
    if (!this.config.token_id)
      throw new AppError('USER_TOKEN_REQUIRED', 'Este servidor no tiene token común de BookStack.');
    return {Authorization: `Token ${this.config.token_id}:${this.config.token_secret}`, Accept: accept};
  }

  /** Señal que se activa al cancelar quien llama o al agotarse el plazo. */
  withDeadline(signal, ms) {
    const deadline = AbortSignal.timeout(ms);
    return {deadline, signal: signal ? AbortSignal.any([signal, deadline]) : deadline};
  }

  /** Sube una captura a la galería, asociada a una página. Devuelve la ficha de la imagen, con su url. */
  async uploadImage({page_id, name, data, type}, options) {
    const form = new FormData();
    form.set('type', 'gallery');
    form.set('uploaded_to', String(page_id));
    form.set('name', name);
    form.set('image', new Blob([data], {type}), `captura.${type.slice(6).replace('jpeg', 'jpg')}`);
    return this.send('POST', 'image-gallery', form, options);
  }

  /** Escritura. Nunca se reintenta sola: repetir un POST podría duplicar contenido. */
  async send(method, path, body, options = {}) {
    if (method === 'DELETE' && !this.config.allow_delete)
      throw new AppError('ROUTE', 'El borrado de páginas está desactivado en este servidor MCP.');
    if (!WRITE_ROUTES[method]?.test(path)) throw new AppError('ROUTE', 'Ruta de escritura no permitida.');
    const {signal} = this.withDeadline(options.signal, this.config.request_budget_ms);
    return this.limiter.run(async () => {
      let status, ok, text;
      try {
        const hasBody = body !== null && body !== undefined;
        const response = await this.fetch(new URL(`${this.config.base_url}/api/${path}`), {
          method,
          headers: {
            ...this.headers('application/json'),
            ...(hasBody && !(body instanceof FormData) ? {'Content-Type': 'application/json'} : {}),
          },
          ...(hasBody ? {body: body instanceof FormData ? body : JSON.stringify(body)} : {}),
          redirect: 'error',
          signal,
        });
        ({status, ok} = response);
        text = (await readBody(response, this.config.max_response_bytes, signal)).toString('utf8');
      } catch {
        throw new AppError(
          signal.aborted ? 'TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
          'No se pudo completar la escritura en BookStack; compruebe si se aplicó antes de repetir.',
        );
      }
      if (!ok) throw this.rejected(status, 'escritura', {body: text});
      return text.trim() ? parseJson(text) : {};
    }, signal);
  }

  /** Lectura, con reintentos acotados ante errores temporales. options: signal, text, binary, maxBytes, fondo (indexado). */
  async get(path, params = {}, options = {}) {
    if (!READ_ROUTES.test(path)) throw new AppError('ROUTE', 'Ruta de API no permitida.');
    const url = new URL(`${this.config.base_url}/api/${path}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    if (options.background) await this.budget.wait(options.signal);
    // El indexado no tiene plazo de cola: puede ceder el paso todo lo que haga falta. Cada intento sí lo tiene.
    const {deadline, signal} = options.background
      ? {deadline: {}, signal: options.signal}
      : this.withDeadline(options.signal, this.config.request_budget_ms);
    const start = Date.now();
    try {
      for (let attempt = 0; ; attempt++) {
        const r = await this.limiter.run(() => this.fetchOnce(url, options, signal), signal, options.background);
        if (r.ok) return r.data;
        const isTransient = TRANSIENT_STATUSES.includes(r.status);
        if (!isTransient || attempt >= this.config.max_retries)
          throw this.rejected(r.status, 'consulta', {retryable: isTransient, body: r.body});
        const delay = retryDelay(r.retryAfter, attempt);
        // BookStack suele pedir que se espere hasta el minuto siguiente: si no cabe en el plazo, se dice ya.
        if (!options.background && Date.now() - start + delay >= this.config.request_budget_ms)
          throw new AppError(
            errorCodeFor(r.status),
            `BookStack rechazó la consulta (HTTP ${r.status}) y pide esperar ${Math.ceil(delay / 1000)} s antes de repetirla.`,
            true,
          );
        await sleep(delay, undefined, {signal, ref: !options.background});
      }
    } catch (error) {
      if (options.signal?.aborted) throw new AppError('CANCELLED', 'Operación cancelada.');
      if (deadline.aborted) throw new AppError('TIMEOUT', 'Se agotó el presupuesto de la consulta a BookStack.', true);
      if (error instanceof AppError) throw error;
      throw new AppError('UPSTREAM_UNAVAILABLE', 'No se pudo completar la consulta a BookStack.', true);
    }
  }

  async fetchOnce(url, options, signalTotal) {
    const attemptTimeout = AbortSignal.timeout(this.config.request_timeout_ms);
    const signal = signalTotal ? AbortSignal.any([signalTotal, attemptTimeout]) : attemptTimeout;
    try {
      const accept = options.binary ? 'image/*' : options.text ? 'text/plain' : 'application/json';
      const response = await this.fetch(url, {method: 'GET', headers: this.headers(accept), redirect: 'error', signal});
      this.budget.update(response.headers, response.status);
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        // Un 403 dice en el cuerpo si el token ha caducado o falta un permiso. Si no se puede leer, se queda sin motivo.
        let body;
        if (response.status === 403)
          body = await readBody(response, MAX_ERROR_BYTES, signal).then(String, () => undefined);
        else await response.body?.cancel();
        return {ok: false, status: response.status, retryAfter, body};
      }
      const raw = await readBody(response, options.maxBytes ?? this.config.max_response_bytes, signal);
      return {
        ok: true,
        data: options.binary ? raw : options.text ? raw.toString('utf8') : parseJson(raw.toString('utf8')),
      };
    } catch (error) {
      if (error instanceof AppError && error.code !== 'CANCELLED') throw error;
      if (signal.aborted) throw new AppError('TIMEOUT', 'BookStack excedió el tiempo de respuesta.', true);
      throw new AppError(
        'UPSTREAM_UNAVAILABLE',
        `No se pudo contactar con BookStack: ${networkFailureReason(error)}`,
        true,
      );
    }
  }
}
