// Query planning and local re-ranking for BookStack search.
//
// BookStack search ORs plain terms and scores by term frequency, and any `¿?¡!,;` attached to a
// term makes that term unmatchable (a natural question returns 0 results). So we:
//   1. never send the raw question; we send cleaned keywords (stop words removed),
//   2. send a second, shorter query with the most discriminative terms,
//   3. fuse both rankings (RRF) and re-rank with term coverage over title, snippet and tags.
// Everything is lexical, deterministic and bounded: no embeddings, no external calls.
// Used when the section index is off or still building, for other content types and for mode=exact.
// Its stop words and stemmer differ from search-index.mjs on purpose: they are tuned to BookStack's own search.
import {AppError} from './errors.mjs';
import {fold, htmlToLine} from './text.mjs';

// Function words and question scaffolding (es/en). These carry no topic and inflate BookStack scores.
const STOP = new Set(
  (
    'a al algo alguna alguno ante antes aun aunque como con contra cual cuales cuando cuanto cuantos cuanta cuantas de del desde donde dos el ella ellos en entre era es esa ese eso esta estan este esto estos fue ha han hay he la las le les lo los mas me mi mis muy ni no nos nuestro nuestra o os otra otro otros para pero poco por porque pues que quien se ser si sin sobre son su sus tambien tan tanto te tiene tengo toda todo todos tras tu un una uno unos unas usted ya y yo eso esa algun ' +
    'hacer hago hacemos hace puedo puede podemos podria debo debe deberia quiero necesito tengo tenemos saber se sabe miro mira reviso revisar compruebo comprobar averiguo veo ver saco sacar empiezo empezar dice dicen sigue queda pasa ocurre cosas cosa forma manera caso algo bien mal vez ' +
    'the a an and are as at be by can could do does for from had has have how i if in into is it its me my no not of on or our please should so that the their them then there these this to was we what when where which who why will with you your about after before check verify get'
  ).split(/\s+/),
);

// Bounded, generic domain synonyms (es↔en and common admin jargon). Never page names or IDs.
const SYNONYMS = new Map(
  Object.entries({
    backup: 'copia',
    copias: 'backup',
    restore: 'restauracion',
    recuperar: 'restauracion',
    simulacro: 'prueba',
    caduca: 'vigencia',
    expire: 'caduca',
    expira: 'caduca',
    certificate: 'certificado',
    cert: 'certificado',
    disk: 'disco',
    space: 'espacio',
    lleno: 'espacio',
    hueco: 'espacio',
    borrar: 'liberar',
    journal: 'journalctl',
    logs: 'registros',
    log: 'registros',
    unidad: 'systemd',
    unit: 'systemd',
    wiki: 'bookstack',
    conector: 'mcp',
    cve: 'vulnerabilidad',
    vulnerabilidades: 'vulnerabilidad',
    paquetes: 'dependencias',
    dependencia: 'dependencias',
    ruta: 'rutas',
    route: 'rutas',
    resuelve: 'resolucion',
    resolver: 'resolucion',
  }),
);

// Co-occurrence concepts inherited from 0.1.x (folded text → added term).
const CONCEPTS = [
  [
    /\b(servicio|servicios|service|services)\b.*\b(linux|estado|funciona|status|arranca)\b|\blinux\b.*\b(servicio|service)\b/,
    'systemd',
  ],
  [/\b(recupera\w*|restaura\w*|restore|recovery)\b/, 'restauracion'],
  [/\b(segmenta\w*)\b/, 'vlan'],
];

// Light Spanish/English stemmer: enough to match plurals and common derivations.
export function stem(word) {
  const w = fold(word);
  if (w.length <= 4 || /[\d./_-]/.test(w)) return w;
  for (const suf of [
    'aciones',
    'amientos',
    'amiento',
    'acion',
    'ciones',
    'cion',
    'mente',
    'ando',
    'iendo',
    'ados',
    'adas',
    'ado',
    'ada',
    'ing',
    'es',
    's',
    'ar',
    'er',
    'ir',
    'a',
    'o',
    'e',
  ])
    if (w.endsWith(suf) && w.length - suf.length >= 4) return w.slice(0, -suf.length);
  return w;
}

// A token is technical if it looks like a command, flag, path, acronym, code or number.
// Lowercase acronyms (dns, npm, tls, ssh, df) are short and nearly vowel-less in es/en.
const acronymLike = f => f.length >= 2 && f.length <= 5 && (f.match(/[aeiou]/g) ?? []).length <= 1;
const technical = raw =>
  /[\d./_-]/.test(raw) || /^[A-Z]{2,}$/.test(raw) || /[a-z][A-Z]/.test(raw) || acronymLike(fold(raw));
// Topical but generic in admin questions: kept for recall, down-weighted for ranking.
const GENERIC = new Set(
  'problema problemas error errores fallo fallos acceder acceso cuenta sistema sistemas equipo servidor maquina datos informacion archivo archivos cambio cambios paso pasos'.split(
    ' ',
  ),
);

export function tokenize(query) {
  // Keep tokens such as /var, --since, 10.0.0.5, s_client, mTLS; drop surrounding punctuation.
  return (String(query).match(/(?<![-./])[-./]*[\p{L}\p{N}][\p{L}\p{N}_./:=-]*/gu) ?? [])
    .map(t => t.replace(/(?<![.:])[.:]+$/, ''))
    .filter(Boolean);
}

export function keywords(query) {
  const seen = new Set(),
    out = [];
  for (const raw of tokenize(query)) {
    const f = fold(raw);
    if (STOP.has(f) || f.length < 2 || seen.has(f)) continue;
    seen.add(f);
    out.push({
      raw,
      term: f,
      stem: stem(f),
      technical: technical(raw),
      weight: technical(raw) ? 2 : GENERIC.has(f) ? 0.5 : f.length >= 7 ? 1.3 : 1,
    });
  }
  return out;
}

// BookStack syntax: a leading '-' negates a term and '=' is not indexed, so `--max-depth=1` or
// `-x` would *exclude* pages. Flags are sent as their plain words ("max-depth"), never negated.
export function searchable(term) {
  const t = term.replace(/^-+/, '').split('=')[0];
  return t.length >= 2 ? t : null;
}

export function queryPlan(query, assisted = true) {
  // Los caracteres de control son justo lo que se quiere rechazar.
  // eslint-disable-next-line no-control-regex
  if (!query.trim() || query.length > 300 || /[{}\x00-\x1f]/.test(query))
    throw new AppError('BAD_QUERY', 'Use una consulta de texto de hasta 300 caracteres, sin filtros entre llaves.');
  const original = query.trim();
  if (!assisted) return [original];
  const kw = keywords(original);
  if (!kw.some(k => searchable(k.term)))
    return [
      original
        .replace(/[¿?¡!,;]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || original,
    ];
  // Variant 1: every topical term (BookStack ORs them), bounded to 10.
  const all = kw
    .map(k => searchable(k.term))
    .filter(Boolean)
    .slice(0, 10);
  // Variant 2: the most discriminative terms + synonyms, so a single generic word cannot dominate.
  const salient = [...kw]
    .sort((a, b) => b.weight - a.weight || b.term.length - a.term.length)
    .map(k => searchable(k.term))
    .filter(Boolean)
    .slice(0, 4);
  const folded = fold(original);
  const extra = [
    ...kw.map(k => SYNONYMS.get(k.term) ?? SYNONYMS.get(k.stem)),
    ...CONCEPTS.filter(([re]) => re.test(folded)).map(([, t]) => t),
  ].filter(t => t && !kw.some(k => k.term === t));
  const focused = [...new Set([...salient, ...extra])].slice(0, 6);
  const variants = [all.join(' ')];
  if ((focused.join(' ') !== variants[0] && kw.length > 1) || extra.length) variants.push(focused.join(' '));
  return [...new Set(variants)].slice(0, 2);
}

export const snippetOf = item => htmlToLine(item?.preview_html?.content ?? item?.preview_content?.content ?? '');

function fieldStems(text) {
  return new Set(tokenize(text).map(t => stem(t)));
}
const keysOf = k => {
  const syn = SYNONYMS.get(k.term) ?? SYNONYMS.get(k.stem);
  return [k.stem, ...(syn ? [stem(syn)] : [])];
};
function fields(item) {
  return {
    title: fieldStems(item.name),
    body: fieldStems(
      snippetOf(item) +
        ' ' +
        (item.tags ?? []).map(t => `${t.name} ${t.value}`).join(' ') +
        ' ' +
        (item.book?.name ?? ''),
    ),
  };
}

// Coverage in [0,1]: weighted share of query terms present in title (full) or snippet/tags (half).
// `idf` (optional) scales each term by how rare it is among the retrieved candidates.
export function coverage(item, kw, idf = null, f = fields(item)) {
  if (!kw.length) return 0;
  let got = 0,
    total = 0;
  for (const k of kw) {
    const w = k.weight * (idf?.get(k.term) ?? 1),
      keys = keysOf(k);
    total += w;
    if (keys.some(s => f.title.has(s))) got += w;
    else if (keys.some(s => f.body.has(s))) got += 0.5 * w;
  }
  return total ? got / total : 0;
}

// Reciprocal-rank fusion across variants plus coverage. Term rarity is estimated BM25-style over the
// candidate pool itself, so a word repeated in many titles (e.g. a section name) stops dominating.
export function rerank(candidates, query) {
  const kw = keywords(query),
    n = candidates.length;
  const fs = candidates.map(c => fields(c.item));
  const idf = new Map(
    kw.map(k => {
      const keys = keysOf(k);
      const df = fs.filter(f => keys.some(s => f.title.has(s) || f.body.has(s))).length;
      return [k.term, Math.max(0.15, Math.log(1 + (n - df + 0.5) / (df + 0.5)))];
    }),
  );
  candidates.forEach((c, i) => {
    c.final = c.rrf * 10 + 1.2 * coverage(c.item, kw, idf, fs[i]);
  });
  return candidates.sort((a, b) => b.final - a.final || a.firstRank - b.firstRank || a.item.id - b.item.id);
}
