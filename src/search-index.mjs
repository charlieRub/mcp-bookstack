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
// Quien usa su propio token de BookStack no busca aquí, sino en una vista hecha solo con sus páginas (user-index.mjs).

import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {getHeapStatistics} from 'node:v8';
import {aborted} from './errors.mjs';
import {auxiliaryFetch, readBody} from './bookstack-api.mjs';
import {DEFAULTS, hasUserTokens} from './config.mjs';
import {fold, hasHiddenText, htmlToText, listHeadings, sanitizeForModel} from './text.mjs';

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
    // Lenguajes que se quedarían en una sola letra: «C#», «F#» y «C++».
    .replace(/(?<![a-z0-9])([cf])#(?![a-z0-9#])/g, '$1sharp')
    .replace(/(?<![a-z0-9])c\+\+(?![a-z0-9+])/g, 'cplusplus')
    .split(/[^a-z0-9ñ._-]+/)
    .flatMap(w => [w, ...w.split(/[._-]/)])
    .map(w => w.replace(/^[._-]+|[._-]+$/g, ''))
    .filter(w => w.length >= 2 && !STOP.has(w))
    .map(stem);

// Sinónimos habituales de sistemas (español/inglés). Peso 0,5 frente al término original.
const SYNONYM_WORDS = [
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
  ['tarea programada', 'programar tarea', 'cron', 'schtasks', 'timer'],
  ['sudo', 'permisos de administrador', 'permisos de root'],
  ['ip fija', 'ip estatica', 'static ip'],
];
const SYNONYM_GROUPS = SYNONYM_WORDS.map(g => g.map(w => stem(fold(w))));
// Los de varias palabras («desde casa») se buscan como frase en la pregunta: dan las raíces del resto de su grupo.
const SYNONYM_PHRASES = SYNONYM_WORDS.flatMap(g =>
  g
    .filter(w => w.includes(' '))
    .map(w => ({phrase: ` ${fold(w)} `, stems: [...new Set(g.filter(o => o !== w).flatMap(o => tokens(o)))]})),
);

// Erratas: una sola letra cambiada, de más, de menos o dos vecinas cruzadas («chekmk», «prosmox»), con la misma inicial.
const MIN_TYPO_LENGTH = 6; // en palabras cortas una letra cambia de tema: redis / redes
const MAX_CORRECTED = 4;
const compact = w => w.replace(/[._-]/g, '');
export function isTypoOf(a, b) {
  if (a === b || a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length)
    return (
      a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
    );
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

// Identificadores: con guion, punto o dos puntos entre letras/dígitos, o con dígitos (≥3 caracteres).
export const extractIdentifiers = q => [
  ...new Set(
    (String(q).match(/-?[A-Za-z0-9]+(?:(?:::|[-_.:/])[A-Za-z0-9]+)+|-?\b[A-Za-z]*\d[A-Za-z0-9]*\b/g) ?? [])
      .map(x => x.toLowerCase())
      .filter(x => x.replace(/^-/, '').length >= 3 && !/^(de|la|el)$/.test(x))
      // Un número corto suelto (105, 230) suele ser un dato de la persona (VM, VMID), no de la documentación.
      .filter(x => !/^-?\d{1,3}$/.test(x)),
  ),
];

// Términos que identifican «de qué» va la pregunta: nombres propios (Salesforce, Exchange).
const COMMON_WORDS = new Set(
  'como cómo que qué cual cuál donde dónde cuando cuándo quien quién para por con sin una uno unos unas los las del el la en es son hay mi tu su nos me te se yo hola oye vale necesito quiero tengo puedo hacer how what where when which the and for with linux windows server servidor sede norte sur centro'.split(
    ' ',
  ),
);
// La mayúscula de principio de frase no hace de un verbo o un pronombre un nombre propio («Estoy montando…», «Cuántas…»).
// Formas enteras, no comienzos: «Debian», «Habitat», «Nvidia» o «Alibaba» también pueden abrir la frase.
const SENTENCE_STARTERS =
  /^(?:est(?:oy|[aá][ns]?|amos|aban?|[aá]bamos|uv[oe]|[eé]n?|os?)|acab(?:o|a|an|amos|é|ó|ar|aron)|teng(?:o|a|an|amos)|ten(?:emos|er|ed|[ií]an?|[ií]amos|iendo)|hab(?:[ií]an?|er|emos|[ií]amos|r[ií]a)|hemos|quer(?:emos|er|r[ií]an?|[ií]an?|[ií]amos)|quisiera|podr[ií]a(?:n|s|mos|is)?|podemos|pued[aeo]n?|puedes|deb(?:o|es?|emos|en|[ií]a|ían|er[ií]an?|er[ií]amos)|soy|somos|voy|vamos|van|cu[aá]nt[oa]s?|cu[aá]l(?:es)?|alg[uú]n(?:[oa]s?)?|desde|despu[eé]s|antes|ahora|ayer|hasta|sobre|seg[uú]n|entonces|tambi[eé]n|adem[aá]s|aunque|porque|mientras|todos?|todas?|nuestr[oa]s?|buen[oa]s|gracias|favor|ens[eé][ñn]a(?:me|nos|r)?|mu[eé]stra(?:me|nos)?|busc(?:o|a|ar|amos|ando)|crea|crear|hazme|ay[uú]da(?:me|nos|r)?|gu[ií]a(?:me|nos)?|lista|resum(?:e|en|ir|eme)|res[uú]meme|compar(?:a|ar|ativa)|expl[ií]c(?:a|ar|ame|anos)|persona|equipo)$/u;
// Infinitivos y gerundios, con o sin pronombre («crearlo», «quedarme», «montando»): tampoco nombran un tema.
const VERB_WITH_PRONOUN = /(?:[aeiáéí]r|[aá]ndo|i[eé]ndo|y[eé]ndo)(?:me|te|se|nos)?(?:lo|la|los|las|le|les)?$/u;
const FINITE_VERB = /(?:[aei]mos|[^b]aban?|ían?|[aei]rian?|é|ó|í|aron|ieron|ando|iendo)$/;
// «Despliego un…», «Olvidé la…»: un verbo lleva detrás el artículo; un producto, casi nunca.
const BEFORE_ARTICLE = /^\s+(?:el|la|los|las|un|una|unos|unas|al|mi|que|me|nos)\s/i;
/** Nombres propios de una pregunta. known(palabra): si ya sale en la documentación, la mayúscula inicial no dice nada. */
export function extractKeyTerms(q, known = () => false) {
  const out = new Set();
  const text = String(q);
  for (const m of text.matchAll(
    /(?:^|[\s(«"'¿¡])([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:[A-Z][a-záéíóúñ]+)*)(?=$|[\s)»"'?!.,;:])/gu,
  )) {
    const t = m[1].toLowerCase();
    const at = m.index + m[0].indexOf(m[1]);
    const starts = /(?:^|[.?!¿¡:;\n])[\s(«"'¿¡]*$/.test(text.slice(0, at));
    if (
      starts &&
      (SENTENCE_STARTERS.test(t) || FINITE_VERB.test(t) || BEFORE_ARTICLE.test(text.slice(at + t.length)) || known(t))
    )
      continue;
    if (t.length >= 5 && !COMMON_WORDS.has(t)) out.add(t);
  }
  return [...out];
}
/** Nombres propios de varias palabras cortas («Palo Alto»), que extractKeyTerms no ve por su longitud. */
export const extractShortNames = q =>
  [...String(q).matchAll(/(?<![\p{L}\d])[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,3}(?: [A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,3})+(?![\p{L}\d])/gu)]
    .map(m => m[0].toLowerCase())
    .filter(name => !name.split(' ').some(w => COMMON_WORDS.has(w)));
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

/** Un párrafo más largo que un trozo (una tabla de 300 filas) se parte por líneas; cada parte de una tabla repite la cabecera. */
function splitLongParagraph(paragraph) {
  if (paragraph.length <= MAX_SECTION_CHARS) return [paragraph];
  const lines = paragraph.split('\n');
  const header = /^\s*\|/.test(lines[0]) && /^[\s|:-]+$/.test(lines[1] ?? '') ? lines.splice(0, 2).join('\n') : '';
  const parts = [];
  let current = header;
  for (const line of lines) {
    if (current !== header && current.length + line.length > MAX_CHUNK_CHARS) {
      parts.push(current);
      current = header;
    }
    current += (current ? '\n' : '') + line;
  }
  return [...parts, current];
}

function splitLongSection(body) {
  if (body.length <= MAX_SECTION_CHARS) return [body];
  const parts = [];
  let current = '';
  for (const paragraph of body.split('\n\n').flatMap(splitLongParagraph)) {
    if (current && current.length + paragraph.length > MAX_CHUNK_CHARS) {
      parts.push(current);
      current = '';
    }
    current += (current ? '\n\n' : '') + paragraph;
  }
  if (current) parts.push(current);
  return parts;
}

// Sin comentarios HTML: ocultos en la página, sus títulos y su texto no pueden ser secciones ni llegar al modelo.
const pageText = page =>
  sanitizeForModel(String(page.markdown || htmlToText(page.html, {markHeadings: true})).replace(/\r/g, ''));
/**
 * Fuente de una página sin el texto que BookStack pega de otras ({{@12}}): el HTML dibujado lo trae con los permisos del
 * token del índice, y quien lee puede no tenerlos. Undefined si no hay diferencia. Sin raw_html (BookStack antiguo) no se
 * puede saber: queda solo el título.
 */
function withoutIncludes(page) {
  const raw = {...page, html: typeof page.raw_html === 'string' ? page.raw_html : ''};
  const seen = ({html, markdown}) => (markdown ? hasHiddenText(html) : htmlToText(html).replace(/\s+/g, ' ').trim());
  return seen(raw) === seen(page) ? undefined : raw;
}

/** Lista completa de un tipo de elemento; null si hay más de max (no se acumula nada). */
export async function listAll(api, path, max = Infinity, options = {}) {
  const out = [];
  for (;;) {
    // Se avanza por lo recibido: BookStack puede dar menos de 500 por petición (API_MAX_ITEM_COUNT).
    const d = await api.get(path, {count: 500, offset: out.length}, options);
    if ((d.total ?? 0) > max) return null;
    out.push(...(d.data ?? []));
    if (!d.data?.length || out.length >= (d.total ?? 0)) return out;
  }
}

/**
 * Secciones {head, body, parent, section} de una página (o de su texto), en orden. Un título sin texto se omite si
 * solo agrupa los subapartados que lo siguen; si no, es contenido («## VLAN 30: telefonía») y se conserva.
 * parent: título de la sección que la contiene (distingue «SW-07 › Reiniciar un puerto» de «SW-13 › Reiniciar un puerto»).
 * section: número de la sección; los trozos de una sección larga comparten número.
 */
export function sectionsOf(page) {
  const lines = (typeof page === 'string' ? page : pageText(page)).split('\n');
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
    const next = headingMarks[n + 1];
    if (!body && t.text && (t.level > 1 || n > 1) && !(next?.level > t.level))
      return [{head: t.text, body: '', parent, section: n}];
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

// Número de cada sección (x.n): orden de su página en el índice × SLOT + su posición en la página. Desempata como una
// reconstrucción completa y mantiene ordenadas las listas, así que una página se quita o se pone en su sitio sin rehacer
// las demás. Una página no llega a SLOT secciones: BookStack devuelve como mucho 8 MiB (max_response_bytes).
const SLOT = 2 ** 24;
/** Primera posición de la lista (ordenada por n) con n ≥ valor. */
function lowerBound(list, n) {
  let lo = 0,
    hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].n < n) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** Añade la sección x en su sitio de una lista ordenada por n (al reconstruir, al final). */
function insertSorted(list, x) {
  if (list.at(-1).n < x.n) list.push(x);
  else list.splice(lowerBound(list, x.n), 0, x);
}
/** Inserta varias secciones seguidas en la posición at, por tandas: una página enorme no agota la pila de argumentos. */
function insertBlock(list, at, items) {
  for (let i = 0; i < items.length; i += 10000) list.splice(at + i, 0, ...items.slice(i, i + 10000));
}
// V8 guarda los trozos de 13 caracteres o más (de split, slice, trim…) como referencias a la cadena de la que salen: una
// raíz larga o un título mantendrían en memoria la página entera (y plegada, al doble de bytes). Lo que se guarda en el
// índice se copia aparte.
const detach = s => (s.length >= 13 ? (' ' + s).slice(1) : s);
const isIdentifierTerm = t => /[._-]/.test(t) && /[a-z]/.test(t) && /\d/.test(t);
/**
 * Tramos del texto en minúsculas que pueden contener un identificador de la pregunta (extractIdentifiers): solo
 * letras y cifras ASCII con . _ : / -, y con alguna cifra o separador. Buscar un identificador aquí equivale a buscarlo
 * en todo el texto en minúsculas: no lleva espacios y siempre tiene una cifra o un separador. Ocupa una fracción del texto.
 */
const identifierRuns = text =>
  (
    String(text)
      .toLowerCase()
      .match(/[a-z0-9._:/-]+/g) ?? []
  )
    .filter(r => /[\d._:/-]/.test(r))
    .join(' ');

/** ¿Está el identificador entero? «10.0.0.1» no está en «10.0.0.12», ni «srv-1» en «srv-10». */
function hasIdentifier(runs, id) {
  // En una IPv6 o una MAC las letras también son cifras: «fe80::1» no está en «fe80::1a».
  const digit = /^(?=.*:.*:)[\da-f:]+$/.test(id) ? c => /[\da-f]/.test(c ?? '') : c => c >= '0' && c <= '9';
  for (let at = runs.indexOf(id); at >= 0; at = runs.indexOf(id, at + 1))
    if (!(digit(id[0]) && digit(runs[at - 1])) && !(digit(id.at(-1)) && digit(runs[at + id.length]))) return true;
  return false;
}

/** Suma de frecuencias por raíz: campos = [[texto, peso], …]. intern: una sola copia de cada raíz (SectionIndex.intern). */
function termFrequencies(fields, intern = t => t) {
  const tf = new Map();
  let len = 0;
  for (const [text, weight] of fields)
    for (const t of tokens(text)) {
      const f = tf.get(t);
      tf.set(f === undefined ? intern(t) : t, (f ?? 0) + weight);
      len += weight;
    }
  return {tf, len};
}

/** Parte de BM25 que depende de la sección: satura las repeticiones y compensa la longitud (k1 = 1,2; b = 0,75). */
const bm25Saturation = (f, len, media) => (f ? (f * 2.2) / (f + 1.2 * (0.25 + (0.75 * len) / media)) : 0);

// Parte del heap de Node que puede ocupar el índice: el resto es para las peticiones, las propuestas y el recolector.
const HEAP_SHARE = 0.8;
/** Heap que admite el proceso, en bytes. Según la versión, el límite de V8 suma la generación joven, donde el índice no cabe. */
function heapLimit() {
  const options = [process.env.NODE_OPTIONS, ...process.execArgv].join(' ');
  const mb = Number([...options.matchAll(/--max[-_]old[-_]space[-_]size[= ](\d+)/g)].at(-1)?.[1]);
  return Math.min(getHeapStatistics().heap_size_limit, mb > 0 ? mb * 2 ** 20 : Infinity);
}
/**
 * Memoria aproximada de una página en el índice, en bytes: texto, frecuencias y listas de sus raíces (las palabras, que se
 * comparten, van aparte). Se calcula porque el heap en uso incluye basura sin recoger. Contrastado con el heap real: ±10 %.
 */
const mapBytes = size => 28 * 2 ** Math.ceil(Math.log2(Math.max(4, size))); // V8 reserva los Map en potencias de dos
const pageBytes = ({chunks, tf, words, stems}) =>
  chunks.reduce(
    (n, {body, tf: own}) =>
      n + 350 + body.length * (/[^\0-\xff]/.test(body) ? 2 : 1) + mapBytes(own.size) + 9 * (own.size + tf.size),
    600 + mapBytes(tf.size) + 20 * (words.length + stems.length),
  );
/** Palabras de 5 letras o más de un texto, sin repetir. */
const pageWords = text => [
  ...new Set(
    fold(text)
      .split(/[^a-z0-9ñ]+/)
      .filter(w => w.length >= 5),
  ),
];
const WORD_BYTES = 300; // cada palabra o raíz distinta, con su sitio en los mapas globales

export class SectionIndex {
  constructor(api, config, log = () => {}) {
    this.api = api;
    this.config = {...DEFAULTS, ...config};
    this.log = log;
    this.pages = new Map(); // id → página con sus secciones (chunks)
    this.books = new Map(); // id → nombre
    this.chapters = new Map(); // id → {name, book_id}
    this.ready = false;
    this.heapBudget = HEAP_SHARE * heapLimit();
    this.unread = []; // páginas que no se han podido leer: no están en la búsqueda
    this.recentWrites = new Map(); // lo guardado por el asistente durante el refresco en curso: no se pisa con lecturas anteriores
    this.lexicalReady = new Promise(r => {
      this.markReady = r;
    });
    this.strings = new Map(); // copia única de cada palabra y raíz del índice (intern)
    this.rebuildPostings();
  }

  /** Una sola copia de cada palabra o raíz para todo el índice, sin arrastrar el texto del que salió. */
  intern(s) {
    let v = this.strings.get(s);
    if (v === undefined) this.strings.set((v = detach(s)), v);
    return v;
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
  listAll(path, max) {
    return listAll(this.api, path, max, {background: true});
  }

  clearAll(code) {
    for (const m of [this.pages, this.books, this.chapters]) m.clear();
    this.rebuildPostings();
    this.ready = false;
    this.log({event: 'index_revoked', code});
  }

  /** Memoria aproximada del índice, en bytes. */
  memoryBytes() {
    let bytes = WORD_BYTES * this.strings.size;
    for (const p of this.pages.values()) bytes += p.bytes;
    return bytes;
  }

  /** ¿Ocupa el índice más de lo que admite el proceso? Pasarse no da un error: Node muere y se cae también la lectura. */
  exceedsMemory() {
    return this.memoryBytes() > this.heapBudget;
  }

  /** Wiki demasiado grande para tenerla en memoria: se vacía el índice y se usa el buscador de BookStack. */
  giveUp(details) {
    if (this.ready || this.pages.size) this.clearAll('TOO_LARGE');
    this.tooLarge = true;
    this.log({event: 'index_too_large', ...details});
  }

  chapterName(id) {
    return this.chapters.get(id)?.name ?? '';
  }

  indexPage(full) {
    const page = this.buildPage(full);
    const source = hasUserTokens(this.config) ? withoutIncludes(full) : undefined;
    if (source) {
      page.own = this.buildPage(source); // la que ven las vistas de cada persona
      page.bytes += page.own.bytes;
    }
    this.pages.set(full.id, page);
  }

  buildPage(full) {
    const book = this.books.get(full.book_id) ?? '';
    const chapter_id = full.chapter_id || null;
    const chapter = this.chapterName(chapter_id);
    const text = pageText(full);
    const sections = sectionsOf(text).filter(
      s => !this.config.index_skip_meta || !META_SECTIONS.test(stripHeadingMarkup(s.head)),
    );
    // Una página sin texto (solo capturas, un adjunto o el título) también se tiene que encontrar, por su título.
    if (!sections.length) sections.push({head: '', body: '', parent: '', section: 0});
    const intern = t => this.intern(t);
    const chunks = sections.map((s, position) => ({
      head: detach(s.head), // el título sale de una línea de la página: sin copiarlo, retendría la página entera
      body: s.body,
      parent: detach(s.parent),
      section: s.section,
      position,
      ...termFrequencies(
        [
          [s.head, 2],
          [s.parent, 1],
          [s.body, 1],
        ],
        intern,
      ),
      // Leve preferencia por secciones con código, tablas o pasos: suelen contener la respuesta.
      rich: s.body.length >= 150 && s.body.split('\n').some(isRichLine),
      ids: undefined, // tramos que pueden contener un identificador (identifierRuns), al buscar el primero
    }));
    const page = {
      updated_at: full.updated_at,
      name: full.name,
      slug: full.slug,
      book,
      book_id: full.book_id,
      chapter,
      chapter_id,
      chunks,
      ...termFrequencies(
        [
          [full.name, 3],
          [`${book} ${chapter}`, 1],
        ],
        intern,
      ),
      thin: chunks.reduce((n, c) => n + c.body.length, 0) < this.config.thin_page_chars,
      hidden_text: hasHiddenText(full.html),
      // Palabras y raíces de la página entera, también de lo que no da resultados (títulos sin texto, «Registro de
      // cambios»): de ellas sale qué parte de una pregunta no aparece en ninguna página. Listas sin repetidos, en el
      // orden del texto; las búsquedas usan sus mapas globales (vocabulary y stemPages).
      words: pageWords([full.name, book, chapter, text].join(' ')).map(intern),
      stems: Array.from(new Set(tokens(`${full.name} ${book} ${chapter} ${text}`)), intern),
      ids: undefined,
      entries: undefined, // sus secciones en el índice (addToIndex)
      seq: undefined, // su orden en el índice
    };
    page.bytes = pageBytes(page);
    return page;
  }

  /**
   * Copia de una página para otro índice, con los nombres de libro y capítulo que puede ver esa persona. Las secciones (texto
   * y vectores) se comparten; si algún nombre cambia, se rehace lo que se calculó con él.
   */
  copyPage(p, book, chapter) {
    const copy = {...p, own: undefined, entries: undefined, seq: undefined};
    if (book === p.book && chapter === p.chapter) return copy;
    const names = `${book} ${chapter}`;
    const text = [p.name, names, ...p.chunks.flatMap(c => [c.parent, c.head, c.body])].join(' ');
    return {
      ...copy,
      book,
      chapter,
      ids: undefined,
      ...termFrequencies([
        [p.name, 3],
        [names, 1],
      ]),
      words: pageWords(text),
      stems: [...new Set(tokens(text))],
    };
  }

  /** Otras páginas que contienen alguno de estos textos tal cual (órdenes que una propuesta quita de su página). */
  pagesWith(texts, exceptId) {
    if (!texts?.length) return []; // sin órdenes quitadas no hay nada que buscar: no se recorre la wiki entera
    const flat = s => s.replace(/\s+/g, ' ');
    const wanted = texts.slice(0, 50).map(t => [t, flat(t)]);
    const out = [];
    for (const [id, p] of this.pages) {
      if (id === exceptId) continue;
      const body = flat(p.chunks.map(c => c.body).join('\n'));
      const found = wanted.filter(([, f]) => body.includes(f)).map(([t]) => t);
      if (found.length) out.push({id, nombre: p.name, libro: p.book, textos: found});
    }
    return out;
  }

  /**
   * Estructuras globales rehechas desde cero con todas las páginas: índice invertido raíz → secciones que la contienen,
   * longitudes medias, identificadores y vocabulario. Se usa al cargar la wiki y si se vacía; después, cada página que
   * cambia se quita y se vuelve a poner sola (syncPage), con el mismo resultado que rehacerlo todo.
   */
  rebuildPostings() {
    this.indexed = new Map(); // id → página tal como está en las estructuras globales, en el orden de this.pages
    this.allChunks = []; // todas las secciones, ordenadas por n
    this.postings = new Map(); // raíz → secciones que la contienen, ordenadas por n
    this.identifiers = new Map(); // forma compacta → identificador («sw07» → «sw-07»)
    this.idCandidates = new Map(); // forma compacta → identificadores que la comparten (casi siempre uno)
    this.vocabulary = new Map(); // palabra → páginas que la contienen
    this.stemPages = new Map(); // raíz → páginas que la contienen (en cualquier parte del texto)
    this.totalPag = 0; // sumas de longitudes (enteros): las medias salen exactas también tras cambios sueltos
    this.totalSec = 0;
    this.lastSeq = -1;
    for (const [id, p] of this.pages) this.addToIndex(id, p, ++this.lastSeq);
    this.updateAverages();
    // Solo quedan las copias de palabras y raíces que sigue usando alguna página.
    const live = new Map();
    for (const m of [this.postings, this.vocabulary, this.stemPages]) for (const s of m.keys()) live.set(s, s);
    this.strings = live;
  }

  updateAverages() {
    this.avgPageLength = this.totalPag / this.allChunks.length || 1;
    this.avgSectionLength = this.totalSec / this.allChunks.length || 1;
  }

  /** Pone una página en las estructuras globales con el orden seq (las demás no se tocan). */
  addToIndex(id, p, seq) {
    p.seq = seq;
    p.entries = p.chunks.map((c, position) => ({id, p, c, n: seq * SLOT + position}));
    this.indexed.set(id, p);
    const at = lowerBound(this.allChunks, seq * SLOT);
    if (at === this.allChunks.length) for (const x of p.entries) this.allChunks.push(x);
    else insertBlock(this.allChunks, at, p.entries);
    // Cada sección va en las listas de sus raíces y de las de la página (título, libro, capítulo).
    const record = (t, x) => {
      const list = this.postings.get(t);
      if (!list) {
        this.postings.set(t, [x]);
        this.noteIdentifier(t, true);
        return;
      }
      insertSorted(list, x);
      if (list[0] === x) this.noteIdentifier(t); // puede cambiar qué identificador aparece antes
    };
    for (const x of p.entries) {
      for (const t of x.c.tf.keys()) record(t, x);
      for (const t of p.tf.keys()) if (!x.c.tf.has(t)) record(t, x);
      this.totalPag += p.len;
      this.totalSec += x.c.len;
    }
    for (const w of p.words) this.vocabulary.set(w, (this.vocabulary.get(w) ?? 0) + 1);
    for (const s of p.stems) {
      const list = this.stemPages.get(s);
      if (list) list.push(p);
      else this.stemPages.set(s, [p]);
    }
  }

  /** Quita una página de las estructuras globales: solo sus secciones, raíces y palabras. */
  removeFromIndex(p) {
    const first = p.seq * SLOT;
    this.allChunks.splice(lowerBound(this.allChunks, first), p.entries.length);
    const terms = new Set(p.tf.keys());
    for (const c of p.chunks) for (const t of c.tf.keys()) terms.add(t);
    for (const t of terms) {
      const list = this.postings.get(t);
      const from = lowerBound(list, first);
      let to = from;
      while (to < list.length && list[to].p === p) to++;
      if (to - from === list.length) {
        this.postings.delete(t);
        this.noteIdentifier(t, false);
        this.forget(t);
      } else {
        list.splice(from, to - from);
        if (from === 0) this.noteIdentifier(t);
      }
    }
    this.totalPag -= p.len * p.entries.length;
    for (const c of p.chunks) this.totalSec -= c.len;
    for (const w of p.words) {
      const n = this.vocabulary.get(w) - 1;
      if (n) this.vocabulary.set(w, n);
      else {
        this.vocabulary.delete(w);
        this.forget(w);
      }
    }
    for (const s of p.stems) {
      const list = this.stemPages.get(s);
      const i = list?.indexOf(p) ?? -1;
      if (i < 0) continue;
      if (list.length === 1) {
        this.stemPages.delete(s);
        this.forget(s);
      } else {
        list[i] = list.at(-1);
        list.pop();
      }
    }
  }

  /** Olvida la copia de una palabra o raíz que ya no usa ninguna página. */
  forget(s) {
    if (!this.postings.has(s) && !this.vocabulary.has(s) && !this.stemPages.has(s)) this.strings.delete(s);
  }

  /**
   * Lleva a las estructuras globales lo que hay ahora en this.pages para esa página (nueva, cambiada o quitada).
   * keepsSlot: la página ya estaba en this.pages, así que conserva su orden; si no, va la última, como en this.pages.
   */
  syncPage(id, keepsSlot = true) {
    const old = this.indexed.get(id);
    if (old) this.removeFromIndex(old);
    const p = this.pages.get(id);
    if (!p || !old || !keepsSlot) this.indexed.delete(id);
    if (p) this.addToIndex(id, p, old && keepsSlot ? old.seq : ++this.lastSeq);
    this.updateAverages();
  }

  /**
   * Identificadores con separadores, para corregir los que se escriben sin ellos («sw07» → «sw-07»). Si varios comparten
   * la forma compacta, vale el que aparece antes en el índice, igual que al reconstruirlo. present: true si la raíz acaba
   * de entrar en el índice, false si acaba de salir, undefined si solo han cambiado sus secciones.
   */
  noteIdentifier(t, present) {
    if (!isIdentifierTerm(t)) return;
    const key = compact(t);
    const group = this.idCandidates.get(key) ?? [];
    if (present === true) group.push(t);
    else if (present === false) {
      if (group.includes(t)) group.splice(group.indexOf(t), 1);
    } else if (group.length < 2) return;
    if (!group.length) {
      this.idCandidates.delete(key);
      this.identifiers.delete(key);
      return;
    }
    this.idCandidates.set(key, group);
    this.identifiers.set(key, group.length === 1 ? group[0] : this.firstRecorded(group));
  }

  /** De varias raíces, la que entró antes en el índice: por su primera sección y, en ella, por el orden de sus raíces. */
  firstRecorded(terms) {
    const order = t => {
      const x = this.postings.get(t)[0];
      const own = [...x.c.tf.keys()].indexOf(t);
      const rest = [...x.p.tf.keys()].filter(k => !x.c.tf.has(k)).indexOf(t);
      return [x.n, own >= 0 ? own : x.c.tf.size + rest];
    };
    return terms.map(t => [t, order(t)]).sort(([, a], [, b]) => a[0] - b[0] || a[1] - b[1])[0][0];
  }

  /** Tras guardar un capítulo. Las páginas que ya lo usaban se releen en el siguiente refresco. */
  upsertChapter(ch) {
    if (!ch?.id) return;
    const entry = {name: ch.name, book_id: ch.book_id};
    this.chapters.set(ch.id, entry);
    if (this.busy) this.recentWrites.set(`c${ch.id}`, () => this.chapters.set(ch.id, entry));
  }

  /** Tras borrar una página: deja de encontrarse en el acto. */
  removePage(id) {
    // Una lectura en curso (refresco o primer indexado) no puede devolverla a la búsqueda.
    if (this.busy) this.recentWrites.set(`p${id}`, () => this.pages.delete(id));
    if (this.pages.delete(id) && this.ready) this.syncPage(id);
  }

  /**
   * Tras guardar una página con el token de una persona. Lo que devuelve BookStack lleva sus permisos, no los del índice:
   * se vuelve a leer con el del índice, y si este no la ve, no entra.
   */
  async rereadPage(id) {
    if (!this.ready) return; // el primer indexado la incorporará
    try {
      await this.reloadPage(id);
      if (this.hasEmbeddings && !this.busy) await this.embedMissing();
    } catch (e) {
      this.log({event: 'index_error', message: errorText(e)}); // la recogerá el siguiente refresco
    }
  }

  /** Tras guardar una página: se encuentra en el acto, sin esperar al refresco. */
  upsertPage(full) {
    if (!full?.id) return;
    if (this.busy)
      this.recentWrites.set(`p${full.id}`, () =>
        full.draft || full.template ? this.pages.delete(full.id) : this.indexPage(full),
      );
    if (!this.ready) return; // el primer indexado la incorporará al terminar
    const existed = this.pages.has(full.id);
    if (full.draft || full.template) this.pages.delete(full.id);
    else this.indexPage(full);
    this.syncPage(full.id, existed);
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
      // Si se guardó mientras se leía, vale lo guardado. Con el índice ya cargado, la página entra en el acto.
      if (!this.recentWrites.has(`p${id}`)) {
        const existed = this.pages.has(id);
        this.indexPage(page);
        if (this.ready) this.syncPage(id, existed);
      }
      return true;
    } catch (e) {
      if (isRevoked(e)) throw e;
      if (e?.code === 'NOT_FOUND') {
        if (this.pages.delete(id) && this.ready) this.syncPage(id);
      } else this.pageError = errorText(e);
      return false; // fallo puntual: se conserva la versión anterior y se reintenta en el siguiente refresco
    }
  }

  async refresh() {
    this.busy = true;
    this.recentWrites.clear();
    const t0 = Date.now();
    try {
      const max = Math.min(this.config.index_max_pages ?? Infinity, this.pagesThatFit ?? Infinity);
      const all = await this.listAll('pages', max);
      if (!all) return this.giveUp({max});
      this.tooLarge = false;
      const listed = all.filter(p => !p.draft && !p.template);
      await this.loadNames();
      const visibleIds = new Set(listed.map(p => p.id));
      const removed = [...this.pages.keys()].filter(id => !visibleIds.has(id) && !this.recentWrites.has(`p${id}`));
      for (const id of removed) {
        this.pages.delete(id);
        if (this.ready) this.syncPage(id);
      }
      const changed = listed.filter(p => this.hasChanged(p));
      const failed = [];
      this.pageError = undefined;
      for (let i = 0; i < changed.length && !this.stopped; i += 8) {
        const batch = changed.slice(i, i + 8);
        const ok = await Promise.all(batch.map(p => this.reloadPage(p.id)));
        failed.push(...batch.filter((_, k) => !ok[k]).map(p => p.id));
        if (this.exceedsMemory()) {
          // No se vuelve a intentar mientras la wiki no tenga menos páginas: releerla entera en cada refresco la cargaría.
          this.pagesThatFit = Math.min(this.pages.size, all.length) - 1;
          return this.giveUp({
            max: this.pagesThatFit,
            message:
              'El índice no cabe en la memoria del proceso: se usa el buscador de BookStack. Para tenerlo, sube la memoria del contenedor (mem_limit) y la de Node (NODE_OPTIONS=--max-old-space-size) y reinicia.',
          });
        }
      }
      if (this.stopped) return;
      this.unread = failed.filter(id => visibleIds.has(id) && !this.pages.has(id));
      // Primer indexado: todo de una vez. Después, cada página cambiada o quitada ya se ha llevado al índice ella sola.
      if (!this.ready) {
        for (const [k, restore] of this.recentWrites) if (k[0] === 'p') restore();
        this.rebuildPostings();
      }
      this.ready = true;
      this.markReady();
      if (changed.length || removed.length) {
        this.log({
          event: 'index_refresh',
          pages: this.pages.size,
          sections: this.allChunks.length,
          changed: changed.length,
          ...(removed.length ? {removed: removed.length} : {}),
          ...(failed.length ? {failed: failed.length, failed_pages: failed.slice(0, 20), error: this.pageError} : {}),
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
          de_cache: Math.max(0, this.allChunks.length - n),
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
    this.auxFetch ??= auxiliaryFetch(this.config);
    const r = await this.auxFetch(url, {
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
    // Hay servidores que repiten la clave en su error («invalid key …»): no pasa al registro.
    const detail = String(error?.message ?? '');
    const shown = (apiKey ? detail.replaceAll(apiKey, '[clave]') : detail).slice(0, 160);
    const e = new Error(`HTTP ${r.status}${shown ? ': ' + shown : ''}`);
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
  embedMissing() {
    // De una en una: dos a la vez pedirían los mismos vectores y pisarían la caché.
    const turn = (this.embedding ?? Promise.resolve()).then(() => this.embedPending());
    this.embedding = turn.catch(() => {});
    return turn;
  }

  async embedPending() {
    if (!this.cache) this.loadCache();
    const own = [...this.pages.values()].flatMap(({own: p}) => p?.chunks.map(c => ({p, c})) ?? []);
    const keyOf = new Map([...this.allChunks, ...own].map(x => [x, this.cacheKey(this.docText(x))]));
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

  /** Palabras de la pregunta que no están en ninguna página y lo más parecido que sí: [{buscado, encontrado}]. */
  corrections(query) {
    const out = [];
    for (const w of new Set(fold(query).match(/[a-z0-9ñ]+(?:[._-][a-z0-9ñ]+)*/g) ?? [])) {
      if (out.length >= MAX_CORRECTED) break;
      const t = stem(w);
      if (STOP.has(w) || this.postings.has(t) || synonyms(t).length) continue;
      let found;
      if (/\d/.test(w)) found = this.identifiers.get(compact(w));
      else if (w.length >= MIN_TYPO_LENGTH) found = this.closestWord(w);
      if (found) out.push({buscado: w, encontrado: found});
    }
    return out;
  }

  /** La palabra de la documentación a una errata de distancia que sale en más páginas; a igualdad, la que sale antes. */
  closestWord(w) {
    let best = 0,
      found = [];
    for (const [v, n] of this.vocabulary) {
      if (n < best || !isTypoOf(w, v)) continue;
      if (n > best) [best, found] = [n, [v]];
      else found.push(v);
    }
    if (found.length < 2) return found[0];
    // «Antes»: en el orden de las páginas y, dentro de cada una, en el de su texto (el orden en que se reconstruye).
    const wanted = new Set(found);
    for (const p of this.indexed.values()) for (const v of p.words) if (wanted.has(v)) return v;
    return found[0];
  }

  // ── Búsqueda ── Cada lista contiene {x: sección, s: puntos}, de mayor a menor.
  lexical(query, book_id) {
    const termWeights = new Map(tokens(query).map(t => [t, 1]));
    for (const t of [...termWeights.keys()])
      for (const s of synonyms(t)) if (!termWeights.has(s)) termWeights.set(s, 0.5);
    const plain = ` ${fold(query).replace(/[^a-z0-9ñ]+/g, ' ')} `;
    for (const {phrase, stems} of SYNONYM_PHRASES)
      if (plain.includes(phrase)) for (const s of stems) if (!termWeights.has(s)) termWeights.set(s, 0.5);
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
    if (this.tooLarge) return false; // no va a estarlo: esperar solo retrasaría cada búsqueda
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
      // Igual que localizarlos en el título, capítulo y sección en minúsculas, sin guardar una copia de todo el texto.
      x.p.ids ??= identifierRuns(`${x.p.name}\n${x.p.chapter}`);
      x.c.ids ??= identifierRuns(`${x.c.head}\n${x.c.body}`);
      const n = ids.filter(id => hasIdentifier(x.p.ids, id) || hasIdentifier(x.c.ids, id)).length;
      if (n) addScore(x, (scale * n) / ids.length);
    }
  }

  /** Quien escribe el título de una página busca esa página: entera la sube la primera; dentro de una frase, unos puestos. */
  boostTitles(query, book_id, scale, addScore) {
    const asked = new Set(tokens(query));
    for (const p of this.indexed.values()) {
      if (book_id && p.book_id !== book_id) continue;
      p.titleStems ??= [...new Set(tokens(p.name))];
      const n = p.titleStems.length;
      if (!n || !p.titleStems.every(t => asked.has(t))) continue;
      const boost = n === asked.size ? scale : n >= 2 ? scale * 0.15 : 0;
      if (boost) p.entries.forEach(x => addScore(x, boost));
    }
  }

  /** Aplica el máximo de secciones por página y añade la sección vecina a las cortas. */
  selectResults(ranked, limit) {
    const {per_page_cap, first_page_cap, context_neighbor} = this.config;
    const perPage = new Map(),
      out = [];
    for (const x of ranked) {
      if (out.length >= limit) break;
      // Otro trozo de una sección ya elegida: si caben juntos, se une a ella en su orden, sin ocupar otro hueco. Si no
      // caben va aparte: unidos se recortarían, y lo recortado podría ser justo el trozo que responde.
      const same = out.find(
        o =>
          o.id === x.id &&
          o.c.section === x.c.section &&
          o.c.body.length + x.c.body.length + 2 <= this.config.section_chars,
      );
      if (same) {
        same.pieces++;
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
      out.push({...x, pieces: 1, ...(next ? {neighbor: next} : {})});
    }
    return out;
  }

  /**
   * Secciones de cada página que se quedan fuera (por el máximo por página o de resultados) y contienen las mismas
   * palabras de la pregunta, o sus sinónimos, que la mejor de las enseñadas: sin saber que existen, el modelo daría por
   * completa una lista que no lo es. Si la pregunta solo coincide con el título, cuentan todas las de la página.
   */
  hiddenSections(query, results) {
    const {per_page_cap, first_page_cap} = this.config;
    const has = (c, t) => c.tf.has(t) || synonyms(t).some(y => c.tf.has(y));
    const asked = [...new Set(tokens(query))].filter(t => !REQUEST_WORDS.has(t));
    const hits = r => asked.filter(t => has(r.c, t));
    // Las que llegaron a su máximo y las que mejor encajan: de las que comparten una palabra suelta, el aviso sería ruido.
    const best = Math.max(0, ...results.map(r => hits(r).length));
    const out = new Map();
    for (const id of new Set(results.map(r => r.id))) {
      const shown = results.filter(r => r.id === id);
      const matched = shown.map(hits).sort((a, b) => b.length - a.length)[0];
      const capped = shown.length >= (id === results[0].id ? first_page_cap : per_page_cap);
      if (matched.length < best && !capped) continue;
      if (!matched.length && !asked.some(t => has(shown[0].p, t))) continue;
      const seen = new Set(shown.map(r => r.c.section));
      const rest = new Set(
        shown[0].p.chunks.filter(c => !seen.has(c.section) && matched.every(t => has(c, t))).map(c => c.section),
      );
      if (rest.size) out.set(id, rest.size);
    }
    return out;
  }

  async search(query, {limit = 6, book_id, signal} = {}) {
    aborted(signal);
    if (!(await this.waitUntilReady(signal))) return {semantic: false, results: [], notReady: true};
    const {fusion_k: k, semantic_weight, exact_boost, thin_page_penalty} = this.config;
    const asked = query;
    const corrected = this.corrections(query);
    if (corrected.length) query = `${query} ${corrected.map(c => c.encontrado).join(' ')}`;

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
    this.boostTitles(asked, book_id, 1.5 / k, addScore);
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
    const uncoveredTerms = [
      ...extractKeyTerms(asked, w => this.appears(stem(fold(w)))).filter(
        t => !corrected.some(c => c.buscado === fold(t)) && !this.vocabulary.has(fold(t)),
      ),
      ...extractShortNames(asked).filter(name => !this.pageWithAll(tokens(name))),
    ];
    const results = this.selectResults(ranked, limit);
    return {
      semantic,
      reranked,
      results,
      hidden: this.hiddenSections(query, results),
      uncoveredTerms,
      uncoveredTopics: this.uncoveredTopics(asked, corrected),
      uncoveredIdentifiers: this.uncoveredIdentifiers(asked, corrected),
      absentWords: this.absentWords(asked, corrected),
      topicWords: text =>
        this.absentWords(text, corrected).filter(w => {
          const t = w.toLowerCase();
          return !SENTENCE_STARTERS.test(t) && !VERB_WITH_PRONOUN.test(t);
        }),
      topicCount: topicsOf(asked).length,
      // ¿Sale en la documentación algo más de lo que se pregunta, aparte de las palabras que faltan?
      restDocumented: (absent, isName) => this.restDocumented(asked, absent, isName),
      unread: this.unread,
      corrected,
    };
  }

  /**
   * Equipos y tickets de la pregunta («SRV-99», «CHG1234») que no salen en ninguna página: sin decirlo, el modelo daría
   * los datos del equipo más parecido.
   */
  uncoveredIdentifiers(query, corrected) {
    const ids =
      String(query).match(/(?<![\p{L}\d._/-])(?:\p{L}+(?:[-_][\p{L}\d]+)*[-_]\d+|[A-Z]{2,}\d{4,})(?![\p{L}\d_/-])/gu) ??
      [];
    return [...new Set(ids)].filter(id => !this.appears(fold(id), corrected));
  }

  /**
   * ¿Sale esta raíz en alguna página? También dentro de otra palabra («micro» en Microsoft, «keepalive» en PersistentKeepalive)
   * o corregida de una errata: decir que no aparece algo que sí está es peor que no avisar.
   */
  appears(stemmed, corrected = []) {
    if (corrected.some(c => stem(c.buscado) === stemmed)) return true;
    const same = [stemmed, compact(stemmed), ...synonyms(stemmed)]; // «SW-07» también es «SW07»
    if (same.some(t => this.stemPages.has(t))) return true;
    if (stemmed.length >= 5) for (const w of this.vocabulary.keys()) if (w.includes(stemmed)) return true;
    return false;
  }

  /** ¿Hay alguna página que contenga todas estas raíces? */
  pageWithAll(stems) {
    if (!stems.length) return this.indexed.size > 0;
    const lists = stems.map(t => this.stemPages.get(t));
    if (lists.some(l => !l)) return false;
    lists.sort((a, b) => a.length - b.length);
    const others = lists.slice(1).map(l => new Set(l));
    return lists[0].some(p => others.every(s => s.has(p)));
  }

  /** ¿Hay alguna página con más de un tercio de estas raíces, contando sus sinónimos? */
  pageWithThirdOf(stems) {
    const hits = new Map();
    for (const t of stems)
      for (const p of new Set([t, ...synonyms(t)].flatMap(y => this.stemPages.get(y) ?? [])))
        hits.set(p, (hits.get(p) ?? 0) + 1);
    for (const n of hits.values()) if (n > stems.length / 3) return true;
    return false;
  }

  /**
   * ¿Aparece alguna otra cosa de las que nombra la pregunta, aparte de lo que falta? Si falta un nombre propio («backup
   * con Commvault»), la pregunta va de él: solo cuentan otro nombre propio, una sigla, un identificador u otro tema.
   * Si falta una palabra corriente («no contesta»), cuenta cualquier sustantivo.
   */
  restDocumented(query, absentWords, isName) {
    const absent = new Set(absentWords.flatMap(w => tokens(w)));
    const acronyms = String(query).match(/(?<![\p{L}\d._-])[A-ZÁÉÍÓÚÑ]{2,}(?![\p{L}\d._-])/gu) ?? [];
    const topics = topicsOf(query).filter(x => !isName || !x.stems.some(t => absent.has(t)));
    return [...extractKeyTerms(query, () => true), ...extractIdentifiers(query), ...acronyms]
      .map(w => stem(fold(w)))
      .concat(topics.flatMap(x => x.nouns))
      .some(t => !absent.has(t) && !REQUEST_WORDS.has(t) && this.appears(t));
  }

  /** Raíces de los sustantivos del texto que no salen en ninguna página. */
  unknownStems(text) {
    return topicsOf(text)
      .flatMap(x => x.nouns)
      .filter(n => !this.appears(n));
  }

  /** Las palabras de la pregunta, tal como se escribieron, que no salen en ninguna página. */
  absentWords(query, corrected = []) {
    return [...new Set(String(query).match(/\p{L}[\p{L}\d-]*/gu) ?? [])].filter(w => {
      const nouns = topicsOf(w).flatMap(x => x.nouns);
      return nouns.length && nouns.every(n => !this.appears(n, corrected));
    });
  }

  /**
   * En una pregunta con varios temas, las partes que no salen en ninguna página: tienen un sustantivo que no aparece
   * en toda la documentación y ninguna página contiene más de un tercio de sus palabras (contando sinónimos).
   * El umbral es conservador: avisar de algo que sí está documentado es peor que no avisar.
   * Así el modelo responde lo que sí está y dice qué parte no está documentada, en vez de rellenarla con lo más parecido.
   */
  uncoveredTopics(query, corrected = []) {
    const parts = topicsOf(query);
    // Una búsqueda de un solo tema solo se juzga si es corta (palabras clave): en una frase larga, contar palabras engaña.
    if (parts.length === 1 && parts[0].stems.length > MAX_SINGLE_TOPIC_STEMS) return [];
    return parts
      .filter(
        ({stems, nouns}) =>
          stems.length >= 2 && nouns.some(n => !this.appears(n, corrected)) && !this.pageWithThirdOf(stems),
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
