// Índice de recuperación por secciones, en memoria (nunca en disco).
//
// Por qué: el buscador de BookStack exige coincidencia de palabras exactas y ordena por página.
// Con las preguntas reales de técnicos («resérvame una IP para la impresora») no encuentra «Crear una reserva».
// Este índice trocea cada página por encabezados y combina:
//   - búsqueda léxica BM25F por campos separados (título/contexto y sección) con raíces en español y sinónimos técnicos;
//   - opcionalmente, embeddings de un servidor propio (Ollama o compatible con OpenAI): búsqueda semántica;
//   - fusión por rangos recíprocos (RRF).
// Devuelve la SECCIÓN que responde, no solo el título: el modelo ve el dato sin adivinar qué página abrir.
//
// Permisos: se construye con el token del MCP, así que solo contiene lo que ese token puede leer
// (lo mismo que read_page). Si el token se revoca (401/403), se vacía al instante.

import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {aborted} from './errors.mjs';
import {readBody} from './bookstack-api.mjs';
import {DEFAULTS} from './config.mjs';
import {fold, htmlToText, listHeadings} from './text.mjs';

/** ¿La línea abre un bloque de código, una lista de pasos o es el separador de una tabla? */
const isRichLine = l =>
  /^\s*(?:```|~~~|1\.\s)/.test(l) || (/^[\s|:-]+$/.test(l) && l.includes('|') && l.includes('--'));

// ---------------------------------------------------------------- Palabras
const STOP = new Set(
  'el la los las un una unos unas de del al a en y o u que como para por con sin se su sus me mi lo le les es son hay esta este esto ese esa eso cual cuando donde quiero necesito tengo puedo hacer hago miro ver saber dice nos te tu ya mas muy pero si no the an of to in on for how what is do my with it that this can i'.split(
    ' ',
  ),
);
const SUFFIXES = [
  'aciones',
  'amientos',
  'amiento',
  'acion',
  'adores',
  'ador',
  'mente',
  'ando',
  'iendo',
  'ados',
  'adas',
  'idos',
  'idas',
  'ado',
  'ada',
  'ido',
  'ida',
  'ar',
  'er',
  'ir',
  'es',
  's',
  'a',
  'o',
  'e',
];

// Primero el plural y después una terminación: «impresoras» → «impresora» → «impresor», igual que «impresora».
export const stem = w => {
  if (/\d/.test(w) || w.length <= 4) return w;
  if (/[^aeiou]es$/.test(w) && w.length - 2 >= 3 && !/(ies|aes)$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith('s') && w.length - 1 >= 4) w = w.slice(0, -1);
  for (const s of SUFFIXES)
    if (s !== 's' && s !== 'es' && w.endsWith(s) && w.length - s.length >= 4) return w.slice(0, -s.length);
  return w;
};

// Pronombres pegados a órdenes («resérvame», «pásame», «dímelo»): la tilde los delata (sin tilde, «volume» no se toca).
const clitic = w => {
  if (!/[áéíóú]/.test(w)) return w;
  for (let i = 0; i < 2; i++) {
    const m = w.match(/^(.{3,}?)(me|te|se|nos|lo|la|le|los|las|les)$/);
    if (!m) break;
    w = m[1];
  }
  return w;
};

export const tokens = s =>
  fold(
    String(s ?? '')
      .toLowerCase()
      .replace(/\p{L}+/gu, clitic),
  )
    .split(/[^a-z0-9ñ._-]+/)
    .flatMap(w => [w, ...w.split(/[._-]/)])
    .map(w => w.replace(/^[._-]+|[._-]+$/g, ''))
    .filter(w => w.length >= 2 && !STOP.has(w))
    .map(stem);

// Sinónimos habituales de sistemas (español/inglés). Peso 0,5 frente al término original.
const SYNONYM_GROUPS = [
  ['copia', 'backup', 'respaldo', 'copias'],
  ['restaurar', 'recuperar', 'restore', 'restauracion'],
  ['reiniciar', 'restart', 'reboot', 'reinicio'],
  ['contraseña', 'password', 'clave'],
  ['caducar', 'caduca', 'expirar', 'vencer', 'caducidad', 'expire'],
  ['desbloquear', 'unlock', 'bloqueada', 'bloqueo', 'lockout'],
  ['mantenimiento', 'maintenance'],
  ['fichero', 'archivo', 'file', 'excel'],
  ['borrar', 'eliminar', 'delete', 'borrado'],
  ['reserva', 'reservar', 'reservation'],
  ['puerto', 'port'],
  ['disco', 'disk', 'espacio', 'lleno'],
  ['cola', 'queue'],
  ['actualizar', 'parche', 'parchear', 'update', 'upgrade', 'patch'],
  ['usuario', 'cuenta', 'user', 'account'],
  ['servidor', 'server', 'host', 'maquina'],
  ['red', 'network'],
  ['registro', 'log', 'logs'],
  ['certificado', 'cert', 'tls', 'ssl'],
  ['ou', 'unidad organizativa', 'organizativa'],
  ['gpo', 'directiva', 'politica de grupo'],
  ['dc', 'controlador de dominio', 'controlador'],
  ['ca', 'entidad certificadora', 'autoridad certificadora', 'pki'],
  ['ad', 'directorio activo', 'active directory', 'directorio'],
  ['ntp', 'hora', 'reloj', 'w32tm', 'chrony', 'timedatectl'],
  ['dns', 'resolucion', 'nombre'],
  ['vm', 'maquina virtual', 'virtual'],
  ['csr', 'peticion de certificado', 'solicitud de certificado'],
  ['ssh', 'clave', 'llave'],
  ['rdp', 'escritorio remoto'],
  ['firewall', 'cortafuegos', 'perimetral'],
  ['vpn', 'teletrabajo', 'desde casa', 'acceso remoto'],
  ['log', 'registro', 'logs', 'journal'],
  ['tarea programada', 'cron', 'schtasks', 'timer'],
].map(g => g.map(w => stem(fold(w))));

// Identificadores: con guion, punto o dos puntos entre letras/dígitos, o con dígitos (≥3 caracteres).
export const extractIdentifiers = q => [
  ...new Set(
    (String(q).match(/-?[A-Za-z0-9]+(?:[-_.:/][A-Za-z0-9]+)+|-?\b[A-Za-z]*\d[A-Za-z0-9]*\b/g) ?? [])
      .map(x => x.toLowerCase())
      .filter(x => x.replace(/^-/, '').length >= 3 && !/^(de|la|el)$/.test(x))
      // Un número corto suelto (105, 230) suele ser un dato de la persona (VM, VMID), no de la documentación.
      .filter(x => !/^-?\d{1,3}$/.test(x)),
  ),
];

// Términos que identifican «de qué» va la pregunta: nombres propios (Salesforce, Salesforce, Exchange).
const COMMON_WORDS = new Set(
  'como cómo que qué cual cuál donde dónde cuando cuándo quien quién para por con sin una uno unos unas los las del el la en es son hay mi tu su nos me te se yo hola oye vale necesito quiero tengo puedo hacer how what where when which the and for with linux windows server servidor sede norte sur centro'.split(
    ' ',
  ),
);
export function extractKeyTerms(q) {
  const out = new Set();
  for (const m of String(q).matchAll(
    /(?:^|[\s(«"'¿¡])([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:[A-Z][a-záéíóúñ]+)*)(?=$|[\s)»"'?!.,;:])/gu,
  )) {
    const t = m[1].toLowerCase();
    if (t.length >= 5 && !COMMON_WORDS.has(t)) out.add(t);
  }
  return [...out];
}
// Partes de una pregunta con varios temas: «alta en AD, VPN y además la cola de impresión» → tres partes.
const TOPIC_SPLIT = /[,;\n]|\s(?:y|e|además|ademas|también|tambien|luego|después|despues)\s/i;
// Palabras de la petición, no del tema («dame los comandos de los dos trabajos»).
const REQUEST_WORDS = new Set(
  tokens(
    'dame dime explica explícame todos todas pasos paso comandos comando trabajos trabajo cosas cosa dos tres ambas ambos hoy mañana noche tarde toca tocan ventana cambios nuevo nueva entra además también luego después primero cómo qué cuál debo procedimiento manera forma devuelve devuelven da dan sale salen aparece falla fallan funciona arranca pasa',
  ),
);
const MAX_SINGLE_TOPIC_STEMS = 5;
// Formas verbales y participios: una palabra desconocida así no indica un tema nuevo («consultan», «recibió»).
const VERB_FORM = /(?:an|en|amos|emos|imos|ar|er|ir|ado|ada|ido|ida|ó|í|é)$/;

/** Partes de la pregunta con sus raíces y las de sus sustantivos probables (palabras largas que no parecen verbos). */
export function topicsOf(q) {
  return String(q)
    .split(TOPIC_SPLIT)
    .map(text => text.trim().replace(/^(?:(?:y|e|además|ademas|también|tambien|luego|después|despues)\s+)+/i, ''))
    .filter(Boolean)
    .map(text => ({
      text,
      stems: [...new Set(tokens(text))].filter(t => !REQUEST_WORDS.has(t)),
      nouns: (text.match(/\p{L}[\p{L}\d-]*/gu) ?? [])
        .filter(w => w.length >= 5 && !VERB_FORM.test(w.toLowerCase()))
        .flatMap(w => tokens(w))
        .filter(t => !REQUEST_WORDS.has(t)),
    }))
    .filter(x => x.stems.length);
}

const synonyms = t =>
  SYNONYM_GROUPS.filter(g => g.includes(t))
    .flat()
    .filter(x => x !== t);

// ---------------------------------------------------------------- Secciones
const stripHeadingMarkup = h =>
  String(h ?? '')
    .replace(/[*_`#]/g, '')
    .trim();
const META_SECTIONS = /^(registro de cambios|historial( de cambios)?|changelog|control de versiones)$/i;
const MAX_SECTION_CHARS = 1800; // una sección más larga se parte por párrafos…
const MAX_CHUNK_CHARS = 1500; // …en trozos de este tamaño

function splitLongSection(body) {
  if (body.length <= MAX_SECTION_CHARS) return [body];
  const parts = [];
  let current = '';
  for (const paragraph of body.split('\n\n')) {
    if (current && current.length + paragraph.length > MAX_CHUNK_CHARS) {
      parts.push(current);
      current = '';
    }
    current += (current ? '\n\n' : '') + paragraph;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Secciones {head, body, parent, section} de una página, en orden. Las vacías se omiten.
 * parent: título de la sección que la contiene (distingue «SW-07 › Reiniciar un puerto» de «SW-13 › Reiniciar un puerto»).
 * section: número de la sección; los trozos de una sección larga comparten número.
 */
export function sectionsOf(page) {
  const lines = String(page.markdown || htmlToText(page.html, {markHeadings: true}))
    .replace(/\r/g, '')
    .split('\n');
  const headingMarks = [{i: -1, text: '', level: 0}, ...listHeadings(lines)];
  const open = []; // títulos abiertos por nivel
  return headingMarks.flatMap((t, n) => {
    while (open.length && open.at(-1).level >= t.level) open.pop();
    // El título de la página (el único de nivel 1 o el primero) no aporta como «padre».
    const parent = open.length > 1 || (open.length === 1 && open[0].level > 1) ? open.at(-1).text : '';
    if (t.level) open.push(t);
    const body = lines
      .slice(t.i + 1, headingMarks[n + 1]?.i)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return body ? splitLongSection(body).map(b => ({head: t.text, body: b, parent, section: n})) : [];
  });
}

// ---------------------------------------------------------------- Índice
const MAX_AUX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_CANDIDATES = 50; // por lista, antes de fusionar
const isRevoked = e => e?.code === 'UNAUTHENTICATED' || e?.code === 'ACCESS_DENIED';
const errorText = e => String(e?.message ?? e).slice(0, 200);
const withTimeout = (signal, ms) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
const byScore = (a, b) => b.s - a.s || a.x.n - b.x.n;

/** Suma de frecuencias por raíz: campos = [[texto, peso], …]. */
function termFrequencies(fields) {
  const tf = new Map();
  let len = 0;
  for (const [text, weight] of fields)
    for (const t of tokens(text)) {
      tf.set(t, (tf.get(t) ?? 0) + weight);
      len += weight;
    }
  return {tf, len};
}

/** Parte de BM25 que depende de la sección: satura las repeticiones y compensa la longitud (k1 = 1,2; b = 0,75). */
const bm25Saturation = (f, len, media) => (f ? (f * 2.2) / (f + 1.2 * (0.25 + (0.75 * len) / media)) : 0);

export class SectionIndex {
  constructor(api, config, log = () => {}) {
    this.api = api;
    this.config = {...DEFAULTS, ...config};
    this.log = log;
    this.pages = new Map(); // id → página con sus secciones (chunks)
    this.books = new Map(); // id → nombre
    this.chapters = new Map(); // id → {name, book_id}
    this.ready = false;
    this.recentWrites = new Map(); // lo guardado por el asistente durante el refresco en curso: no se pisa con lecturas anteriores
    this.lexicalReady = new Promise(r => {
      this.markReady = r;
    });
    this.rebuildPostings();
  }

  // ── Ciclo de vida ──
  start() {
    const tryRefresh = async delayMs => {
      try {
        await this.refresh();
      } catch (e) {
        this.log({event: 'index_error', message: errorText(e), reintento_s: delayMs / 1000});
        await new Promise(r => {
          setTimeout(r, delayMs).unref();
        });
        if (!this.stopped && !this.ready) await tryRefresh(Math.min(delayMs * 2, 60000));
      }
    };
    this.building = tryRefresh(this.config.index_retry_ms ?? 5000);
    this.timer = setInterval(() => {
      if (!this.busy) this.refresh().catch(e => this.log({event: 'index_error', message: errorText(e)}));
    }, this.config.index_refresh_s * 1000);
    this.timer.unref();
    return this;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  // ── Construcción ──
  /** Lista completa de un tipo de elemento; null si hay más de max (no se acumula nada). */
  async listAll(path, max = Infinity) {
    const out = [];
    for (let offset = 0; ; offset += 500) {
      const d = await this.api.get(path, {count: 500, offset}, {background: true});
      if ((d.total ?? 0) > max) return null;
      out.push(...(d.data ?? []));
      if (offset + 500 >= (d.total ?? 0)) return out;
    }
  }

  clearAll(code) {
    for (const m of [this.pages, this.books, this.chapters]) m.clear();
    this.rebuildPostings();
    this.ready = false;
    this.log({event: 'index_revoked', code});
  }

  chapterName(id) {
    return this.chapters.get(id)?.name ?? '';
  }

  indexPage(full) {
    const book = this.books.get(full.book_id) ?? '';
    const chapter_id = full.chapter_id || null;
    const chapter = this.chapterName(chapter_id);
    const sections = sectionsOf(full).filter(
      s => !this.config.index_skip_meta || !META_SECTIONS.test(stripHeadingMarkup(s.head)),
    );
    const chunks = sections.map((s, position) => ({
      ...s,
      position,
      ...termFrequencies([
        [s.head, 2],
        [s.parent, 1],
        [s.body, 1],
      ]),
      // Leve preferencia por secciones con código, tablas o pasos: suelen contener la respuesta.
      rich: s.body.length >= 150 && s.body.split('\n').some(isRichLine),
    }));
    this.pages.set(full.id, {
      updated_at: full.updated_at,
      name: full.name,
      book,
      book_id: full.book_id,
      chapter,
      chapter_id,
      chunks,
      ...termFrequencies([
        [full.name, 3],
        [`${book} ${chapter}`, 1],
      ]),
      thin: chunks.reduce((n, c) => n + c.body.length, 0) < this.config.thin_page_chars,
      words: new Set(
        fold([full.name, ...chunks.flatMap(c => [c.head, c.body])].join(' '))
          .split(/[^a-z0-9ñ]+/)
          .filter(w => w.length >= 5),
      ),
      // Raíces de la página entera: para saber qué parte de una pregunta con varios temas no sale en ninguna.
      stems: new Set([...tokens(full.name), ...chunks.flatMap(c => [...c.tf.keys()])]),
    });
  }

  /** Índice invertido raíz → secciones que la contienen, y longitudes medias. Solo se rehace si algo cambió. */
  rebuildPostings() {
    this.allChunks = [];
    this.postings = new Map();
    let totalPag = 0,
      totalSec = 0;
    for (const [id, p] of this.pages)
      for (const c of p.chunks) {
        const x = {id, p, c, n: this.allChunks.length};
        this.allChunks.push(x);
        totalPag += p.len;
        totalSec += c.len;
        const record = t => {
          const l = this.postings.get(t);
          if (l) l.push(x);
          else this.postings.set(t, [x]);
        };
        for (const t of c.tf.keys()) record(t);
        for (const t of p.tf.keys()) if (!c.tf.has(t)) record(t);
      }
    this.avgPageLength = totalPag / this.allChunks.length || 1;
    this.avgSectionLength = totalSec / this.allChunks.length || 1;
  }

  /** Tras guardar un capítulo. Las páginas que ya lo usaban se releen en el siguiente refresco. */
  upsertChapter(ch) {
    if (!ch?.id) return;
    const entry = {name: ch.name, book_id: ch.book_id};
    this.chapters.set(ch.id, entry);
    if (this.busy) this.recentWrites.set(`c${ch.id}`, () => this.chapters.set(ch.id, entry));
  }

  /** Tras guardar una página: se encuentra en el acto, sin esperar al refresco. */
  upsertPage(full) {
    if (!full?.id) return;
    if (this.busy) this.recentWrites.set(`p${full.id}`, () => this.indexPage(full));
    if (!this.ready) return; // el primer indexado la incorporará al terminar
    if (full.draft || full.template) this.pages.delete(full.id);
    else this.indexPage(full);
    this.rebuildPostings();
    if (this.hasEmbeddings && !this.busy)
      this.embedMissing().catch(e => this.log({event: 'index_embed_error', message: errorText(e)}));
  }

  async loadNames() {
    if (!this.config.index_book_context) return;
    this.books = new Map((await this.listAll('books')).map(b => [b.id, b.name]));
    try {
      this.chapters = new Map((await this.listAll('chapters')).map(c => [c.id, {name: c.name, book_id: c.book_id}]));
      for (const [k, restore] of this.recentWrites) if (k[0] === 'c') restore();
    } catch (e) {
      if (isRevoked(e)) throw e;
      this.log({event: 'index_error', message: 'capítulos: ' + errorText(e)}); // se conservan los nombres anteriores
    }
  }

  hasChanged(p) {
    const current = this.pages.get(p.id);
    return (
      !current ||
      current.updated_at !== p.updated_at ||
      current.chapter_id !== (p.chapter_id || null) ||
      current.book !== (this.books.get(p.book_id) ?? '') ||
      current.chapter !== this.chapterName(p.chapter_id)
    );
  }

  async reloadPage(id) {
    try {
      const page = await this.api.get(`pages/${id}`, {}, {background: true});
      if (!this.recentWrites.has(`p${id}`)) this.indexPage(page); // si se guardó mientras se leía, vale lo guardado
      return true;
    } catch (e) {
      if (isRevoked(e)) throw e;
      if (e?.code === 'NOT_FOUND') this.pages.delete(id);
      return false; // fallo puntual: se conserva la versión anterior y se reintenta en el siguiente refresco
    }
  }

  async refresh() {
    this.busy = true;
    this.recentWrites.clear();
    const t0 = Date.now();
    try {
      const max = this.config.index_max_pages ?? Infinity;
      const all = await this.listAll('pages', max);
      if (!all) {
        // Demasiado grande para tenerlo en memoria: se deja de listar, se vacía y se usa el buscador de BookStack.
        if (this.ready || this.pages.size) this.clearAll('TOO_LARGE');
        this.log({event: 'index_too_large', max});
        return;
      }
      const listed = all.filter(p => !p.draft && !p.template);
      await this.loadNames();
      const visibleIds = new Set(listed.map(p => p.id));
      const removed = [...this.pages.keys()].filter(id => !visibleIds.has(id) && !this.recentWrites.has(`p${id}`));
      for (const id of removed) this.pages.delete(id);
      const changed = listed.filter(p => this.hasChanged(p));
      let failed = 0;
      for (let i = 0; i < changed.length; i += 8) {
        const ok = await Promise.all(changed.slice(i, i + 8).map(p => this.reloadPage(p.id)));
        failed += ok.filter(x => !x).length;
      }
      if (!this.ready) for (const [k, restore] of this.recentWrites) if (k[0] === 'p') restore();
      if (changed.length || removed.length || this.recentWrites.size) this.rebuildPostings();
      this.ready = true;
      this.markReady();
      if (changed.length || removed.length) {
        this.log({
          event: 'index_refresh',
          pages: this.pages.size,
          sections: this.allChunks.length,
          changed: changed.length,
          ...(removed.length ? {removed: removed.length} : {}),
          ...(failed ? {failed: failed} : {}),
          ms: Date.now() - t0,
        });
      }
      if (this.hasEmbeddings) await this.refreshEmbeddings();
    } catch (e) {
      if (isRevoked(e)) this.clearAll(e.code);
      throw e;
    } finally {
      this.busy = false;
    }
  }

  // ── Embeddings: servidor compatible con OpenAI (/v1/embeddings) u Ollama (/api/embed) ──
  get hasEmbeddings() {
    return Boolean(this.config.embed_url && this.config.embed_model);
  }
  get semanticReady() {
    return this.hasEmbeddings && this.allChunks.length > 0 && this.allChunks.every(x => x.c.vec);
  }

  async refreshEmbeddings() {
    const t0 = Date.now();
    try {
      const n = await this.embedMissing();
      if (n || !this.embedLogged)
        this.log({
          event: 'index_embeddings',
          calculadas: n,
          de_cache: this.allChunks.length - n,
          semantica_lista: this.semanticReady,
          ms: Date.now() - t0,
        });
      this.embedLogged = true;
    } catch (e) {
      this.log({event: 'index_embed_error', message: errorText(e)});
    }
  }

  /** POST JSON a un servidor auxiliar (embeddings o rerank), sin seguir redirecciones. */
  async postJson(url, apiKey, body, signal, timeoutMs) {
    aborted(signal);
    const r = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {'Content-Type': 'application/json', ...(apiKey ? {Authorization: `Bearer ${apiKey}`} : {})},
      body: JSON.stringify(body),
      signal: withTimeout(signal, timeoutMs),
    });
    // Cuerpo leído con límite aunque Content-Length falte o mienta: el servidor auxiliar no puede agotar la memoria.
    const text = (await readBody(r, MAX_AUX_RESPONSE_BYTES, signal, 'embeddings')).toString('utf8');
    if (r.ok) return JSON.parse(text);
    const error = (() => {
      try {
        return JSON.parse(text)?.error;
      } catch {
        return undefined;
      }
    })();
    const e = new Error(`HTTP ${r.status}${error?.message ? ': ' + String(error.message).slice(0, 160) : ''}`);
    if (
      error?.type === 'exceed_context_size_error' ||
      /larger than the max context|too large|exceed/i.test(error?.message ?? '')
    ) {
      e.tooLong = {tokens: error.n_prompt_tokens, max: error.n_ctx};
    }
    throw e;
  }

  async embed(texts, signal) {
    const {embed_url: url, embed_model: model, embed_num_ctx: num_ctx} = this.config;
    const ollama = /\/api\/embed\/?$/.test(url);
    const j = await this.postJson(
      url,
      this.config.embed_api_key,
      {model, input: texts, ...(ollama ? {truncate: true, options: {num_ctx}} : {})},
      signal,
      this.config.embed_timeout_ms,
    );
    const vecs = ollama
      ? j.embeddings
      : (j.data ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(d => d.embedding);
    if (!Array.isArray(vecs) || vecs.length !== texts.length) throw new Error('respuesta de embeddings inesperada');
    return vecs.map(v => {
      const norm = Math.hypot(...v) || 1;
      return Float32Array.from(v, x => x / norm);
    });
  }

  /** Texto que se vectoriza para una sección. */
  docText({p, c}) {
    const tpl =
      this.config.embed_doc_template ??
      (this.config.index_book_context ? '{book} › {title}\n{head}\n{text}' : '{title}\n{head}\n{text}');
    const book = !tpl.includes('{chapter}') && p.book && p.chapter ? `${p.book} › ${p.chapter}` : p.book;
    const fields = {book, chapter: p.chapter, title: p.name, head: c.head, text: c.body};
    return tpl
      .replace(/\{(book|chapter|title|head|text)\}/g, (_, k) => fields[k])
      .slice(0, this.maxChars ?? this.config.embed_max_chars);
  }

  cacheKey(text) {
    return createHash('sha256').update(`${this.config.embed_model}\n${text}`).digest('base64url').slice(0, 32);
  }

  loadCache() {
    this.cache = new Map();
    if (!this.config.embed_cache_file) return;
    try {
      const d = JSON.parse(fs.readFileSync(this.config.embed_cache_file, 'utf8'));
      if (d.model !== this.config.embed_model) return;
      for (const [k, b64] of Object.entries(d.entries ?? {})) {
        this.cache.set(k, new Float32Array(Uint8Array.from(Buffer.from(b64, 'base64')).buffer));
      }
    } catch {
      /* no existe o está dañada: se reconstruye */
    }
  }

  /** Deja en la caché solo los vectores vigentes y la guarda (si hay archivo). */
  saveCache(liveKeys) {
    for (const k of this.cache.keys()) if (!liveKeys.has(k)) this.cache.delete(k);
    const f = this.config.embed_cache_file;
    if (!f) return;
    const entries = Object.fromEntries(
      [...this.cache].map(([k, v]) => [k, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')]),
    );
    fs.writeFileSync(f + '.tmp', JSON.stringify({model: this.config.embed_model, entries}), {mode: 0o600});
    fs.renameSync(f + '.tmp', f);
  }

  /** Vectoriza un lote; si el modelo admite menos texto, recorta en proporción y reintenta. */
  async embedBatch(batch) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.embed(batch.map(x => this.docText(x)));
      } catch (e) {
        if (!e.tooLong || attempt >= 4) throw e;
        const {tokens: usedTokens, max} = e.tooLong;
        const ratio = usedTokens && max ? Math.min(max / usedTokens, 0.9) : 0.6;
        this.maxChars = Math.max(200, Math.floor((this.maxChars ?? this.config.embed_max_chars) * ratio * 0.9));
        this.log({event: 'embed_recorte', max_caracteres: this.maxChars, max_tokens_modelo: max ?? null});
      }
    }
  }

  /** Calcula los vectores que falten (primero de la caché). Devuelve cuántos ha calculado. */
  async embedMissing() {
    if (!this.cache) this.loadCache();
    const keyOf = new Map(this.allChunks.map(x => [x, this.cacheKey(this.docText(x))]));
    for (const [x, k] of keyOf) x.c.vec ??= this.cache.get(k);
    const missing = [...keyOf.keys()].filter(x => !x.c.vec);
    const liveKeys = new Set(keyOf.values());
    let lastSaved = Date.now();
    for (let i = 0; i < missing.length; i += this.config.embed_batch) {
      const batch = missing.slice(i, i + this.config.embed_batch);
      const vecs = await this.embedBatch(batch);
      batch.forEach((x, k) => {
        x.c.vec = vecs[k];
        this.cache.set(keyOf.get(x), vecs[k]);
      });
      if (Date.now() - lastSaved > 30000) {
        this.saveCache(liveKeys);
        lastSaved = Date.now();
        this.log({event: 'index_embeddings_progreso', hechas: i + batch.length, total: missing.length});
      }
    }
    if (missing.length || this.cache.size !== liveKeys.size) this.saveCache(liveKeys);
    return missing.length;
  }

  // ── Búsqueda ── Cada lista contiene {x: sección, s: puntos}, de mayor a menor.
  lexical(query, book_id) {
    const termWeights = new Map(tokens(query).map(t => [t, 1]));
    for (const t of [...termWeights.keys()])
      for (const s of synonyms(t)) if (!termWeights.has(s)) termWeights.set(s, 0.5);
    const scores = new Map();
    for (const [t, weight] of termWeights) {
      const postings = this.postings.get(t);
      if (!postings) continue;
      const idf = Math.log(1 + (this.allChunks.length - postings.length + 0.5) / (postings.length + 0.5));
      for (const x of postings) {
        if (book_id && x.p.book_id !== book_id) continue;
        const s =
          bm25Saturation(x.p.tf.get(t), x.p.len, this.avgPageLength) +
          bm25Saturation(x.c.tf.get(t), x.c.len, this.avgSectionLength);
        scores.set(x, (scores.get(x) ?? (x.c.rich ? 0.05 : 0)) + weight * idf * s);
      }
    }
    return [...scores]
      .map(([x, s]) => ({x, s}))
      .sort(byScore)
      .slice(0, MAX_CANDIDATES);
  }

  async semantic(query, book_id, signal) {
    const [q] = await this.embed([(this.config.embed_query_prefix ?? '') + query], signal);
    const out = [];
    for (const x of this.allChunks) {
      if (!x.c.vec || (book_id && x.p.book_id !== book_id)) continue;
      let s = 0;
      for (let i = 0; i < q.length; i++) s += q[i] * x.c.vec[i];
      out.push({x, s});
    }
    return out.sort(byScore).slice(0, MAX_CANDIDATES);
  }

  /** Espera un máximo de index_wait_ms a que el índice léxico esté listo. */
  async waitUntilReady(signal) {
    if (this.ready) return true;
    let release;
    const timeLimit = new Promise(r => {
      release = r;
    });
    const timer = setTimeout(release, this.config.index_wait_ms ?? 3000);
    signal?.addEventListener('abort', release, {once: true});
    await Promise.race([this.lexicalReady, timeLimit]);
    clearTimeout(timer);
    signal?.removeEventListener('abort', release);
    aborted(signal);
    return this.ready;
  }

  /** Lista semántica, o null si no hay embeddings o fallan (se sigue solo con palabras). */
  async trySemantic(query, book_id, signal) {
    if (!this.semanticReady) return null;
    try {
      return await this.semantic(query, book_id, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      this.log({event: 'index_embed_error', message: errorText(e)});
      return null;
    }
  }

  /** Refuerza las secciones que contienen literalmente los identificadores de la pregunta (SRV-01, INC123…). */
  boostIdentifiers(query, book_id, scale, addScore) {
    const ids = extractIdentifiers(query);
    if (!ids.length || !scale) return;
    for (const x of this.allChunks) {
      if (book_id && x.p.book_id !== book_id) continue;
      x.lowercased ??= [x.p.name, x.p.chapter, x.c.head, x.c.body].join('\n').toLowerCase();
      const n = ids.filter(id => x.lowercased.includes(id)).length;
      if (n) addScore(x, (scale * n) / ids.length);
    }
  }

  /** Aplica el máximo de secciones por página y añade la sección vecina a las cortas. */
  selectResults(ranked, limit) {
    const {per_page_cap, first_page_cap, context_neighbor} = this.config;
    const perPage = new Map(),
      out = [];
    for (const x of ranked) {
      if (out.length >= limit) break;
      // Otro trozo de una sección ya elegida: se une a ella en su orden, sin ocupar otro hueco.
      const same = out.find(o => o.id === x.id && o.c.section === x.c.section);
      if (same) {
        same.c = {
          ...same.c,
          body: [same.c, x.c]
            .sort((a, b) => a.position - b.position)
            .map(c => c.body)
            .join('\n\n'),
        };
        same.c.position = Math.min(same.c.position, x.c.position);
        continue;
      }
      const n = perPage.get(x.id) ?? 0;
      if (n >= (!out.length || x.id === out[0].id ? first_page_cap : per_page_cap)) continue;
      perPage.set(x.id, n + 1);
      const next = context_neighbor && x.c.body.length < 400 && x.p.chunks[x.c.position + 1];
      out.push({...x, ...(next ? {neighbor: {head: next.head, body: next.body.slice(0, 700)}} : {})});
    }
    return out;
  }

  async search(query, {limit = 6, book_id, signal} = {}) {
    aborted(signal);
    if (!(await this.waitUntilReady(signal))) return {semantic: false, results: [], notReady: true};
    const {fusion_k: k, semantic_weight, exact_boost, thin_page_penalty} = this.config;

    // 1) Dos listas (palabras y significado) fusionadas por posición.
    const semanticHits = await this.trySemantic(query, book_id, signal);
    const semantic = Boolean(semanticHits?.length);
    const weight = semantic ? semantic_weight : 1;
    const scores = new Map();
    const addScore = (x, s) => scores.set(x, (scores.get(x) ?? 0) + s);
    // Una página pobre cuenta como si estuviera más abajo en cada lista (puesto ÷ factor): si es la que mejor
    // coincide sigue arriba; si coincide poco, cede su sitio. Con factor 0 no puntúa. Multiplicar la suma fusionada la hundiría del todo.
    const place = (x, rank) => (!x.p.thin ? rank : thin_page_penalty ? rank / thin_page_penalty : Infinity);
    this.lexical(query, book_id).forEach(({x}, rank) => addScore(x, 1 / (k + place(x, rank))));
    semanticHits?.forEach(({x}, rank) => addScore(x, weight / (k + place(x, rank))));

    // 2) Ajustes: identificadores exactos y páginas casi vacías.
    this.boostIdentifiers(query, book_id, ((exact_boost || (semantic ? 0 : 1.5)) * weight) / k, addScore);
    let ranked = [...scores]
      .map(([x, s]) => ({x, s}))
      .sort(byScore)
      .map(e => e.x);

    // 3) Reordenador externo, si está configurado.
    let reranked = false;
    if (this.config.rerank_url && ranked.length > 1) {
      try {
        ranked = await this.rerank(query, ranked, signal);
        reranked = true;
      } catch (e) {
        if (signal?.aborted) throw e;
        this.log({event: 'rerank_error', message: errorText(e)});
      }
    }
    const pages = [...this.pages.values()];
    const uncoveredTerms = extractKeyTerms(query).filter(t => !pages.some(p => p.words.has(fold(t))));
    return {
      semantic,
      reranked,
      results: this.selectResults(ranked, limit),
      uncoveredTerms,
      uncoveredTopics: this.uncoveredTopics(query),
      topicCount: topicsOf(query).length,
    };
  }

  /**
   * En una pregunta con varios temas, las partes que no salen en ninguna página: tienen un sustantivo que no aparece
   * en toda la documentación y ninguna página contiene más de un tercio de sus palabras (contando sinónimos).
   * El umbral es conservador: avisar de algo que sí está documentado es peor que no avisar.
   * Así el modelo responde lo que sí está y dice qué parte no está documentada, en vez de rellenarla con lo más parecido.
   */
  /** Raíces de los sustantivos del texto que no salen en ninguna página. */
  unknownStems(text) {
    const pages = [...this.pages.values()];
    return topicsOf(text)
      .flatMap(x => x.nouns)
      .filter(n => !pages.some(p => p.stems.has(n) || synonyms(n).some(y => p.stems.has(y))));
  }

  uncoveredTopics(query) {
    const parts = topicsOf(query);
    // Una búsqueda de un solo tema solo se juzga si es corta (palabras clave): en una frase larga, contar palabras engaña.
    if (parts.length === 1 && parts[0].stems.length > MAX_SINGLE_TOPIC_STEMS) return [];
    const pages = [...this.pages.values()];
    const has = (p, t) => p.stems.has(t) || synonyms(t).some(y => p.stems.has(y));
    return parts
      .filter(
        ({stems, nouns}) =>
          stems.length >= 2 &&
          nouns.some(n => !pages.some(p => has(p, n))) &&
          !pages.some(p => stems.filter(t => has(p, t)).length > stems.length / 3),
      )
      .map(x => x.text);
  }

  async rerank(query, candidates, signal) {
    const {rerank_url, rerank_api_key, rerank_model, rerank_top, rerank_max_chars, rerank_timeout_ms} = this.config;
    const top = candidates.slice(0, rerank_top);
    const documents = top.map(({p, c}) =>
      `${[p.book, p.chapter, p.name].filter(Boolean).join(' › ')}\n${c.head}\n${c.body}`.slice(0, rerank_max_chars),
    );
    const j = await this.postJson(
      rerank_url,
      rerank_api_key,
      {model: rerank_model ?? 'reranker', query, documents, top_n: top.length},
      signal,
      rerank_timeout_ms,
    );
    const res = j.results ?? j.data ?? [];
    if (!res.length) throw new Error('rerank sin resultados');
    const scoreOf = r => r.relevance_score ?? r.score;
    const ranked = new Set(
      [...res]
        .sort((a, b) => scoreOf(b) - scoreOf(a))
        .map(r => top[r.index])
        .filter(Boolean),
    );
    return [...ranked, ...candidates.filter(x => !ranked.has(x))]; // ninguna candidata se pierde
  }
}
