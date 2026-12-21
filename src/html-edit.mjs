import {AppError} from './errors.mjs';
import {
  CHANGELOG,
  CHANGELOG_HEADER,
  changelogLine,
  changelogRow,
  checkDuplicateHeadings,
  columns,
  isSeparator,
  pickSection,
  cleanHeading,
  stripRepeatedHeading,
  tableRowsIn,
} from './markdown-edit.mjs';
import {
  activeHtml,
  blankCode,
  decodeHtml,
  foldTitle as fold,
  headingSpans,
  htmlToLine,
  htmlToText,
  parseHeading,
} from './text.mjs';

export const escHtml = s =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const safeUrl = u => (/^(?:https?:\/\/|adjunto:\d+$|\/uploads\/)/i.test(String(u).trim()) ? String(u).trim() : '');
// Un enlace puede ser además interno de la wiki (/books/…), a un apartado (#…) o un correo.
const safeLink = u => safeUrl(u) || (/^(?:\/(?![/\\])|#|mailto:)/i.test(u) ? u : '');
// `código` con una comilla invertida o varias («`` a`b ``»): se cierra con las mismas que lo abren.
const CODE_SPAN = /(?<!`)(`{1,10})(?!`)([^\n]{0,500}?[^`\n])\1(?!`)/g;
// ![alt](url) y [texto](url), con título opcional y paréntesis dentro de la dirección; o una dirección entre <…>.
const LINK =
  /(!)?\[([^[\]\n]{0,300})\]\(<?((?:[^()\s\n<>]|\([^()\s\n<>]{0,200}\)){1,1000})>?(?:\s{1,5}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'))?\s{0,5}\)|<(https?:\/\/[^\s<>]{1,1000})>/g;

/** Convierte Markdown en línea a HTML limpio y escapado (sin permitir etiquetas ni esquemas activos). */
export function inlineMdToHtml(text) {
  const src = String(text ?? '');
  // Separar tramos de código inline (`...`) para no formatear dentro de ellos.
  let out = '';
  let pos = 0;
  for (const m of src.matchAll(CODE_SPAN)) {
    out += linksToHtml(src.slice(pos, m.index));
    const code = m[1].length > 1 && /^ .*\S.* $/.test(m[2]) ? m[2].slice(1, -1) : m[2];
    out += `<code>${escHtml(code)}</code>`;
    pos = m.index + m[0].length;
  }
  return out + linksToHtml(src.slice(pos));
}

function linksToHtml(part) {
  let out = '';
  let pos = 0;
  for (const m of part.matchAll(LINK)) {
    out += formatInlinePlain(part.slice(pos, m.index));
    const url = m[1] ? safeUrl(m[3]) : safeLink(m[3] ?? m[4]);
    if (m[1] && url) out += `<img src="${escHtml(url)}" alt="${escHtml(m[2])}">`;
    else if (!m[1] && url) out += `<a href="${escHtml(url)}">${formatInlinePlain(m[2] ?? m[4])}</a>`;
    else out += formatInlinePlain(m[0]);
    pos = m.index + m[0].length;
  }
  return out + formatInlinePlain(part.slice(pos));
}

function formatInlinePlain(s) {
  return escHtml(s)
    .replace(/\*\*([^*\n]{1,300})\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]{1,200})\*(?=$|[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
}

/** Como inlineMdToHtml, con los saltos de línea a la vista: dentro de un párrafo o una celda, HTML los ignora. */
const multilineToHtml = text => inlineMdToHtml(text).replace(/\r?\n/g, '<br>');
const cellToHtml = text => multilineToHtml(String(text).replace(/\\\|/g, '|').trim()); // «ps \| wc» viene escapado para Markdown
const rowToHtml = cells => `<tr>${cells.map(c => `<td>${cellToHtml(c)}</td>`).join('')}</tr>`;

const FENCE = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const indentOf = l => /^\s*/.exec(l)[0].replace(/\t/g, '    ').length;
const startsTable = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && isSeparator(lines[i + 1]);
const startsBlock = (lines, i) =>
  FENCE.test(lines[i]) ||
  LIST_ITEM.test(lines[i]) ||
  RULE.test(lines[i]) ||
  /^\s*>/.test(lines[i]) ||
  parseHeading(lines[i].trimStart()) !== null ||
  startsTable(lines, i);

/** Lista que empieza en la línea i, con las que lleve dentro. Conserva el primer número: «2.» tras un bloque de código es el 2. */
function listToHtml(lines, i) {
  const [, , bullet, number] = LIST_ITEM.exec(lines[i]);
  const indent = indentOf(lines[i]);
  const items = [];
  while (i < lines.length && lines[i].trim()) {
    const m = LIST_ITEM.exec(lines[i]);
    const depth = indentOf(lines[i]);
    if (m && depth > indent + 1) {
      const inner = listToHtml(lines, i);
      items.push(items.pop() + inner.html);
      i = inner.next;
    } else if (m && depth >= indent - 1 && Boolean(m[2]) === Boolean(bullet)) {
      items.push(inlineMdToHtml(m[4]));
      i++;
    } else if (!m && depth > indent && !startsBlock(lines, i)) {
      items.push(`${items.pop()}<br>${inlineMdToHtml(lines[i].trim())}`);
      i++;
    } else break;
  }
  const body = items.map(x => `<li>${x}</li>`).join('');
  if (bullet) return {html: `<ul>${body}</ul>`, next: i};
  return {html: `<ol${Number(number) === 1 ? '' : ` start="${Number(number)}"`}>${body}</ol>`, next: i};
}

/** Convierte un fragmento Markdown nuevo a HTML limpio compatible con el editor visual (WYSIWYG) de BookStack. */
export function mdToHtml(md) {
  const lines = String(md ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // Bloque de código: se cierra con la misma valla, igual de larga o más. Su sangría (dentro de una lista) no es del código.
    const fence = FENCE.exec(line);
    if (fence) {
      const [, indent, mark, info] = fence;
      const lang = (info.trim().split(/\s/)[0] ?? '').replace(/[^a-z0-9_+-]/gi, '').slice(0, 40);
      const closes = l => {
        const m = FENCE.exec(l);
        return m && m[2][0] === mark[0] && m[2].length >= mark.length && !m[3].trim();
      };
      const code = [];
      for (i++; i < lines.length && !closes(lines[i]); i++)
        code.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i].trimStart());
      i++;
      out.push(`<pre><code${lang ? ` class="language-${lang}"` : ''}>${escHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = parseHeading(line.trimStart());
    if (h) {
      out.push(`<h${h.nivel}>${inlineMdToHtml(h.texto)}</h${h.nivel}>`);
      i++;
      continue;
    }
    if (startsTable(lines, i)) {
      const header = columns(line).map(c => `<th>${cellToHtml(c)}</th>`);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++)
        rows.push(rowToHtml(columns(lines[i])));
      out.push(`<table><thead><tr>${header.join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const list = listToHtml(lines, i);
      out.push(list.html);
      i = list.next;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++)
        quote.push(inlineMdToHtml(lines[i].replace(/^\s*>\s?/, '')));
      out.push(`<blockquote><p>${quote.join('<br>')}</p></blockquote>`);
      continue;
    }
    if (RULE.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    // Párrafo: junta las líneas seguidas que no abren otro bloque. Siempre avanza al menos una.
    const para = [];
    do para.push(inlineMdToHtml(lines[i++].trim()));
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i));
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('\n');
}

/** Lista de encabezados HTML <h1>..<h6> con sus posiciones exactas en el string. */
export const htmlHeadings = html =>
  headingSpans(blankCode(html)).map(({level, start, end, inner}) => ({
    level,
    text: htmlToLine(inner),
    start,
    openEnd: end,
  }));

/** Localiza una sección en HTML por su título (hasta el siguiente encabezado del mismo nivel o superior, o Registro de cambios). */
export function htmlSection(html, heading, first = false) {
  const {h, next} = pickSection(htmlHeadings(html), heading, {first});
  return {title: h.text, level: h.level, start: h.start, openEnd: h.openEnd, end: next ? next.start : html.length};
}

const CONTAINER_TAG =
  /<(\/?)(div|section|article|main|aside|details|figure|blockquote|table|thead|tbody|tfoot|tr|t[dh]|[uo]l|li)\b[^<>]*>/gi;
/**
 * Etiquetas de un tramo cuya pareja está fuera de él: el cierre del recuadro que envuelve la sección o la apertura del
 * que envuelve la siguiente. Al quitar o sustituir el tramo hay que dejarlas, o la página queda descuadrada.
 */
function looseTags(html, from, to) {
  const open = [],
    loose = [];
  for (const m of blankCode(html.slice(from, to)).matchAll(CONTAINER_TAG)) {
    const tag = {name: m[2].toLowerCase(), start: from + m.index, end: from + m.index + m[0].length, text: m[0]};
    if (!m[1]) open.push(tag);
    else if (open.at(-1)?.name === tag.name) open.pop();
    else loose.push(tag);
  }
  return [...loose, ...open].sort((a, b) => a.start - b.start);
}
const textOf = tags => tags.map(t => t.text).join('');

/** Dónde acaba el contenido de una sección: antes de las etiquetas sueltas del final, que son de sus vecinas. */
function contentEnd(html, sec) {
  let at = sec.end;
  for (const tag of looseTags(html, sec.openEnd, sec.end).reverse()) {
    if (html.slice(tag.end, at).trim()) break;
    at = tag.start;
  }
  return at;
}

/** Quita un tramo sin descuadrar la página; si con él se vacía el recuadro que lo envolvía, el recuadro también se va. */
function removeRange(html, from, to) {
  let before = html.slice(0, from);
  const loose = looseTags(html, from, to);
  for (let m; loose[0]?.text[1] === '/' && (m = /<(div|section|article|aside|figure)\b[^<>]*>\s*$/i.exec(before));) {
    if (m[1].toLowerCase() !== loose[0].name) break;
    before = before.slice(0, m.index);
    loose.shift();
  }
  return before + textOf(loose) + html.slice(to);
}

/**
 * Primera tabla de un tramo: sus filas (texto y columnas de cada celda) y dónde va una fila nueva. Lo que haya en tablas
 * metidas dentro de una celda no cuenta. null si no hay ninguna.
 */
function tableIn(html, from, to) {
  const rows = [];
  let depth = 0,
    cell = null,
    bodyEnd = -1,
    foot = -1;
  for (const m of blankCode(html.slice(from, to)).matchAll(
    /<(\/?)(table|tbody|tfoot|tr|t[dh])\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi,
  )) {
    const at = from + m.index,
      closes = m[1] === '/',
      name = m[2].toLowerCase();
    if (name === 'table') {
      if (!closes) depth++;
      else if (depth && --depth === 0) return {rows, insertAt: bodyEnd >= 0 ? bodyEnd : foot >= 0 ? foot : at};
    } else if (depth !== 1) continue;
    else if (name === 'tbody' && closes) bodyEnd = at;
    else if (name === 'tfoot' && !closes) foot = at;
    else if (name === 'tr' && !closes) rows.push([]);
    else if (name[0] === 't' && name.length === 2 && rows.length && name !== 'tr') {
      if (!closes) cell = {at: at + m[0].length, span: Number(/\bcolspan\s*=\s*["']?(\d{1,3})/i.exec(m[3])?.[1] ?? 1)};
      else if (cell) {
        const text = htmlToLine(html.slice(cell.at, at));
        for (let i = 0; i < Math.max(1, cell.span); i++) rows.at(-1).push(text);
        cell = null;
      }
    }
  }
  return null;
}
const asRow = cells => `| ${cells.map(c => String(c).replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`;

/** La página del editor visual como un Markdown aproximado (títulos, filas y capturas), para analizar qué cambia y qué se pierde. */
export const htmlOutline = html =>
  htmlToText(
    String(html ?? '')
      .replace(/<tr\b[^<>]*>\s{0,20}(?=<t[dh]\b)/gi, '$&<td></td>')
      .replace(/<\/tr>/gi, '<td></td>$&')
      .replace(/<img\b[^<>]*>/gi, tag => {
        const attr = name => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag)?.[1] ?? '';
        return ` ![${attr('alt').replace(/[[\]]/g, '')}](${attr('src').replace(/[()\s]/g, '')}) `;
      }),
    {markHeadings: true},
  )
    .split('\n')
    .map(l => (/^\s*\|/.test(l) ? l.trim() : l))
    .join('\n');

// ---------------------------------------------------------------- Buscar y sustituir texto
const ACTIVE_HTML =
  /<(?:script|iframe|object|embed|style|form|base|meta)\b|<[a-z][^<>]*[\s/"']on[a-z]+\s*=|javascript:/i;
// También con la dirección escrita en entidades («java&#115;cript:») o entre comillas invertidas, que en HTML no son código.
const isActive = text => ACTIVE_HTML.test(text) || activeHtml([text], {html: true}).length > 0;
// Un <usuario> o un <ip> de un comando de ejemplo no es HTML: se escapa para que se vea.
const REAL_TAG =
  /<\/?(?:a|abbr|b|blockquote|br|caption|cite|code|col|colgroup|del|details|div|em|embed|figcaption|figure|form|h[1-6]|hr|i|iframe|img|input|ins|kbd|li|mark|meta|base|object|ol|p|pre|s|script|small|span|strong|style|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|tr|u|ul|video)(?:\s[^<>]*)?\/?>/i;
const ENTITY = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,8});/i;

/**
 * Texto que se ve en la página, con el tramo del HTML del que sale cada carácter. Las entidades van resueltas y los
 * espacios seguidos son uno, como en el navegador; dentro de <pre> se respetan. Cada etiqueta corta el texto con un \0.
 */
function visibleText(src) {
  const plain = [],
    starts = [],
    ends = [],
    inCode = [];
  let pre = 0,
    code = 0;
  const push = (text, from, to) => {
    for (const c of text.split('')) {
      const space = !pre && /\s/.test(c);
      if (space && plain.at(-1) === ' ') {
        ends[ends.length - 1] = to;
        continue;
      }
      plain.push(space || c === '\u00a0' ? ' ' : c);
      starts.push(from);
      ends.push(to);
      inCode.push(pre + code > 0);
    }
  };
  const lastComment = src.lastIndexOf('-->');
  const token = /<!--|<(\/?)([a-z][a-z0-9]*)\b[^<>]*>|&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,8});|[^<&]+|[<&]/gi;
  for (let m; (m = token.exec(src));) {
    const [all, closes, name] = m;
    if (all === '<!--') {
      if (m.index < lastComment) token.lastIndex = src.indexOf('-->', m.index) + 3;
    } else if (name) {
      const tag = name.toLowerCase();
      if (tag === 'br') push('\n', m.index, token.lastIndex);
      else {
        if (tag === 'pre') pre = Math.max(0, pre + (closes ? -1 : 1));
        if (tag === 'code') code = Math.max(0, code + (closes ? -1 : 1));
        plain.push('\0');
        starts.push(m.index);
        ends.push(token.lastIndex);
        inCode.push(false);
      }
    } else if (all[0] === '&' && all.length > 1) push(decodeHtml(all), m.index, token.lastIndex);
    else for (let i = 0; i < all.length; i++) push(all[i], m.index + i, m.index + i + 1);
  }
  return {plain: plain.join(''), starts, ends, inCode};
}

const occurrences = (text, find) => {
  const out = [];
  if (find) for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + find.length)) out.push(at);
  return out;
};

/** Tramos [inicio, fin) de los valores de estos atributos que contienen el texto. */
function inAttributes(src, find, names) {
  const wanted = [...new Set([find, escHtml(find)])];
  const out = [];
  for (const tag of src.matchAll(/<[a-z][^<>]*>/gi))
    for (const a of tag[0].matchAll(new RegExp(`\\s(?:${names})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi'))) {
      const value = a[1] ?? a[2];
      const base = tag.index + a.index + a[0].length - 1 - value.length;
      const hit = wanted.map(w => [w, occurrences(value, w)]).find(([, at]) => at.length);
      if (hit) for (const at of hit[1]) out.push({start: base + at, end: base + at + hit[0].length, attribute: true});
    }
  return out;
}

/** Dónde está el texto que hay que cambiar: [{start, end, code, attribute, raw}]. Más de uno es ambiguo. */
function findSpans(src, find) {
  if (REAL_TAG.test(find)) {
    const raw = occurrences(src, find).map(at => ({start: at, end: at + find.length, raw: true}));
    if (raw.length) return raw;
  }
  const {plain, starts, ends, inCode} = visibleText(src);
  const visible = text => {
    const exact = text.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ');
    const spans = new Map();
    for (const f of new Set([exact, exact.replace(/\s+/g, ' ')]))
      for (const at of f.trim() ? occurrences(plain, f) : [])
        spans.set(at, {start: starts[at], end: ends[at + f.length - 1], code: inCode[at]});
    return [...spans.values()];
  };
  let spans = visible(find);
  // Copiado de read_page(format="html"): «A &amp; B».
  if (!spans.length && ENTITY.test(find)) spans = visible(decodeHtml(find)).map(x => ({...x, escaped: true}));
  if (!spans.length) return inAttributes(src, find, 'href|src|alt|title');
  // Una dirección que se ve y además es el destino del enlace: cambiar solo lo que se lee dejaría el enlace antiguo.
  if (/^\S+[.:/]\S+$/.test(find)) spans.push(...inAttributes(src, find, 'href'));
  return spans;
}

/**
 * El texto está, pero con formato en medio: «puerto <strong>8443</strong> de la VLAN», que read_page enseña como
 * «puerto **8443** de la VLAN». Si lo que cambia cae entero en un tramo seguido, se cambia solo eso y el formato queda igual.
 * Devuelve null si no está, {veces} si está y no se puede cambiar así, o {span, text}.
 */
function acrossFormat(src, find, replace) {
  const {plain, starts, ends, inCode} = visibleText(src);
  const at = []; // posición en plain de cada carácter, sin contar las etiquetas
  for (let i = 0; i < plain.length; i++) if (plain[i] !== '\0') at.push(i);
  const flat = at.map(i => plain[i]).join('');
  const oneLine = s => s.replace(/[\s\u00a0]+/g, ' ').trim();
  const marks = s => (s.match(/\*\*|`/g) ?? []).join('');
  const bare = s => s.replace(/\*\*|`/g, '');
  let [a, b] = [oneLine(find), oneLine(replace)];
  let hits = occurrences(flat, a);
  if (!hits.length && marks(a)) {
    const same = marks(a) === marks(b);
    a = bare(a);
    hits = occurrences(flat, a);
    if (hits.length && !same) return {veces: hits.length}; // también cambia el formato: no se adivina
    b = bare(b);
  }
  if (!hits.length) return null;
  if (hits.length > 1) return {veces: hits.length};
  let from = 0;
  let tail = 0; // lo que tienen igual al principio y al final no se toca
  while (from < Math.min(a.length, b.length) && a[from] === b[from]) from++;
  while (tail < Math.min(a.length, b.length) - from && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  const pos = i => at[hits[0] + i];
  // Palabras enteras, sin salir del tramo.
  while (from > 0 && a[from - 1] !== ' ' && (from === a.length || pos(from - 1) + 1 === pos(from))) from--;
  while (tail > 0 && a[a.length - tail] !== ' ' && pos(a.length - tail - 1) + 1 === pos(a.length - tail)) tail--;
  const to = a.length - tail;
  if (to <= from || pos(to - 1) - pos(from) !== to - 1 - from) return {veces: 1};
  return {
    span: {start: starts[pos(from)], end: ends[pos(to - 1)], code: inCode[pos(from)]},
    text: b.slice(from, b.length - tail),
  };
}

/** Contexto del cambio para buscar secretos: la fila con su cabecera, o el párrafo o la línea donde cae. */
function contextOf(html, from, to) {
  const row = html.lastIndexOf('<tr', from);
  if (row > html.lastIndexOf('</tr', from)) {
    const table = tableIn(html, html.lastIndexOf('<table', row), html.length);
    const end = html.indexOf('</tr>', to);
    return [...(table?.rows[0] ? [asRow(table.rows[0])] : []), htmlOutline(html.slice(row, end < 0 ? to : end + 5))];
  }
  const start = Math.max(
    ...['<p', '<li', '<h', '<div', '<pre', '<br', '\n'].map(t => html.lastIndexOf(t, from - 1)),
    0,
  );
  const ends = ['</p>', '</li>', '</h', '</div>', '</pre>', '<br', '\n'].map(t => html.indexOf(t, to));
  return [htmlToText(html.slice(start, Math.min(...ends.filter(i => i >= 0), html.length)))];
}

function replaceText(src, op, preview) {
  if (!op.find) throw new AppError('INVALID', 'replace_text requiere «find».');
  let spans = findSpans(src, op.find);
  let text = String(op.replace ?? '');
  const split = spans.length ? null : acrossFormat(src, op.find, text);
  if (split?.span) {
    spans = [split.span];
    text = split.text;
  } else if (split?.veces === 1)
    throw new AppError(
      'AMBIGUOUS',
      `«${op.find.slice(0, 120)}» está en la página, pero con formato en medio (negrita, código, un enlace…). Repite TÚ la propuesta con un replace_text por cada trozo seguido que cambie, sin incluir lo que queda igual.`,
    );
  else if (split)
    throw new AppError(
      'AMBIGUOUS',
      `El texto «${op.find.slice(0, 120)}» aparece ${split.veces} veces en la página. Copia un fragmento más largo y único.`,
    );
  const isUrl = /^https?:\/\/\S+$/i;
  const both =
    spans.length === 2 && spans.filter(x => x.attribute).length === 1 && isUrl.test(op.find) && isUrl.test(text);
  if (spans.length > 1 && !both)
    throw new AppError(
      'AMBIGUOUS',
      `El texto «${op.find.slice(0, 120)}» aparece ${spans.length} veces en la página${spans.some(x => x.attribute) ? ' (contando la dirección de sus enlaces)' : ''}. Copia un fragmento más largo y único.`,
    );
  if (!spans.length)
    throw new AppError(
      'AMBIGUOUS',
      `No se encuentra «${op.find.slice(0, 120)}» en el HTML de la página. Lee la página con read_page(format="html") o usa append_to_section / add_section para añadir contenido sin tocar el HTML existente.`,
    );
  const isHtml = spans[0].raw || (!spans[0].code && !spans[0].attribute && REAL_TAG.test(text));
  if ((isHtml || spans.some(x => x.attribute)) && isActive(text))
    throw new AppError('INVALID', 'El reemplazo contiene HTML activo no permitido.');
  const newHtml = ({raw, code, attribute, escaped}) => {
    if (raw || (isHtml && !attribute)) return text;
    const plain = escaped ? decodeHtml(text) : text;
    // En el código y en los atributos, «**» o «_» son texto: no se les da formato.
    if (attribute) return escHtml(plain).replace(/'/g, '&#39;'); // el atributo puede ir entre comillas simples
    return code ? escHtml(plain) : multilineToHtml(plain);
  };
  let html = src;
  for (const x of [...spans].sort((a, b) => b.start - a.start))
    html = html.slice(0, x.start) + newHtml(x) + html.slice(x.end);
  const main = spans.find(x => !x.attribute) ?? spans[0];
  const shift = spans.filter(x => x.start < main.start).reduce((n, x) => n + newHtml(x).length - (x.end - x.start), 0);
  // El trozo puede ser inocente y el resultado no: «https» por «javascript» en la dirección de un enlace.
  if (activeHtml([html], {html: true}).length > activeHtml([src], {html: true}).length)
    throw new AppError('INVALID', 'El reemplazo contiene HTML activo no permitido.');
  const at = main.start + shift;
  const result = newHtml(main);
  return {
    html,
    // Si solo se ha tocado una palabra de la frase, la persona ve la frase entera.
    antes: split ? op.find.slice(0, 600) : preview(src.slice(main.start, main.end)),
    despues: split ? String(op.replace).slice(0, 600) : preview(result),
    filas: contextOf(html, at, at + result.length),
  };
}

/** Aplica una operación sobre el HTML nativo de una página del editor visual sin convertirla a Markdown. */
export function applyHtmlOp(html, op, internal = false) {
  const src = String(html ?? '');
  const preview = s => htmlToText(s).trim().slice(0, 600);

  if (op.op === 'replace_text') return replaceText(src, op, preview);

  if (op.op === 'append') {
    const hs = htmlHeadings(src);
    const log = hs.find(h => fold(h.text) === fold(CHANGELOG));
    const at = log ? log.start : src.length;
    const block = `\n${mdToHtml(op.markdown)}\n`;
    const out = src.slice(0, at) + block + src.slice(at);
    return {html: out, antes: '(final del documento)', despues: preview(block)};
  }

  if (op.op === 'add_section') {
    const title = cleanHeading(op.heading);
    if (!title) throw new AppError('INVALID', 'add_section requiere un título de sección.');
    if (!internal && fold(title) === fold(CHANGELOG))
      throw new AppError('USE_CHANGELOG', 'El «Registro de cambios» se gestiona automáticamente con changelog.');
    const hs = htmlHeadings(src);
    if (hs.some(h => fold(h.text) === fold(htmlToLine(inlineMdToHtml(title)))))
      throw new AppError(
        'SECTION_EXISTS',
        `La sección «${title}» ya existe en la página; usa append_to_section, add_table_row o replace_section sobre ella.`,
      );
    const markdown = stripRepeatedHeading(op.markdown, title);
    const lvl = Math.min(4, Math.max(2, op.level ?? 2));
    const log = hs.find(h => fold(h.text) === fold(CHANGELOG));
    const at = log ? log.start : src.length;
    const block = `\n<h${lvl}>${inlineMdToHtml(title)}</h${lvl}>\n${mdToHtml(markdown)}\n`;
    const out = src.slice(0, at) + block + src.slice(at);
    return {html: out, antes: '(sección nueva)', despues: preview(block)};
  }

  let sec;
  try {
    sec = htmlSection(src, op.heading, internal);
  } catch (e) {
    if (e?.code === 'SECTION_NOT_FOUND' && op.op === 'append_to_section' && op.crear_seccion === true) {
      return applyHtmlOp(src, {op: 'add_section', heading: op.heading, markdown: op.markdown}, internal);
    }
    throw e;
  }

  if (!internal && fold(sec.title) === fold(CHANGELOG)) {
    throw new AppError(
      'USE_CHANGELOG',
      'El «Registro de cambios» no se edita con operations: usa el parámetro changelog (cambio, ticket, motivo, deshacer).',
    );
  }

  if (op.op === 'append_to_section') {
    const table = !op.al_principio && !op.formato_libre && tableIn(src, sec.openEnd, sec.end);
    const rows = table && table.rows[0] ? tableRowsIn(op.markdown, table.rows[0]) : null;
    if (rows) {
      const news = rows.map(rowToHtml).join('');
      return {
        html: src.slice(0, table.insertAt) + news + src.slice(table.insertAt),
        antes: '(tabla HTML)',
        despues: rows.map(r => r.join(' | ')).join('\n'),
        filas: [table.rows[0], ...rows].map(asRow),
      };
    }
    const block = `\n${mdToHtml(op.markdown)}\n`;
    const at = op.al_principio ? sec.openEnd : contentEnd(src, sec);
    const out = src.slice(0, at) + block + src.slice(at);
    const sub = op.al_principio ? null : htmlHeadings(src).findLast(h => h.start > sec.start && h.start < at);
    return {
      html: out,
      antes: preview(src.slice(sec.start, sec.end)),
      despues: preview(block),
      ...(sub?.text ? {dentro_de: sub.text} : {}),
    };
  }

  if (op.op === 'add_table_row') {
    const table = tableIn(src, sec.openEnd, sec.end);
    if (!table) throw new AppError('NO_TABLE', `La sección «${sec.title}» no contiene una tabla HTML.`);
    const header = table.rows[0] ?? [];
    const single = op.row?.length === 1 && header.length > 1 ? columns(op.row[0]) : null; // «3 | 30 | Cámara» en una celda
    const cells = single?.length === header.length ? single : op.row;
    if (!Array.isArray(cells) || (header.length > 0 && cells.length !== header.length))
      throw new AppError(
        'INVALID',
        `La tabla de «${sec.title}» tiene ${header.length} columnas (${header.join(', ')}); la fila debe tener las mismas.`,
      );
    const key = fold(cells[0]);
    const same = key && table.rows.slice(1).find(r => fold(r[0]) === key);
    return {
      html: src.slice(0, table.insertAt) + rowToHtml(cells) + src.slice(table.insertAt),
      antes: '(tabla HTML)',
      despues: cells.join(' | '),
      filas: [header, cells].map(asRow),
      ...(same ? {repetidas: [asRow(same)]} : {}),
    };
  }

  if (op.op === 'remove_section') {
    const out = removeRange(src, sec.start, sec.end);
    // El registro no cuenta: una página que solo conserva su historial está vacía.
    const log = htmlHeadings(out).find(h => fold(h.text) === fold(CHANGELOG));
    const kept = log ? removeRange(out, log.start, htmlSection(out, CHANGELOG, true).end) : out;
    if (htmlToText(kept).replace(/\s+/g, ' ').trim().length < 20)
      throw new AppError('DESTRUCTIVE', `Quitar la sección «${sec.title}» dejaría la página prácticamente vacía.`);
    return {
      html: out,
      antes: preview(src.slice(sec.start, sec.end)),
      despues: '(sección eliminada)',
      seccion: sec.title,
    };
  }

  if (op.op === 'replace_section') {
    let end = sec.end;
    let start = sec.openEnd;
    if (op.hasta) {
      const last = htmlSection(src, op.hasta);
      if (last.start < sec.start)
        throw new AppError(
          'INVALID',
          `«${last.title}» va antes que «${sec.title}»: pon en heading el primero y en hasta el último.`,
        );
      end = sec.level < last.level ? last.end : Math.max(sec.end, last.end);
      const log = htmlHeadings(src).find(h => fold(h.text) === fold(CHANGELOG));
      if (!internal && log && log.start >= sec.start && log.start < end)
        throw new AppError(
          'USE_CHANGELOG',
          'El tramo incluye el «Registro de cambios», que no se sustituye: pon en hasta el apartado anterior.',
        );
      start = sec.start;
    }
    const markdown = op.hasta ? op.markdown : stripRepeatedHeading(op.markdown, sec.title);
    checkDuplicateHeadings(
      markdown.trim().split('\n'),
      htmlHeadings(src)
        .filter(h => h.start < start || h.start >= end)
        .map(h => h.text),
    );
    const block = `\n${mdToHtml(markdown)}\n`;
    const out = src.slice(0, start) + block + textOf(looseTags(src, start, end)) + src.slice(end);
    return {html: out, antes: preview(src.slice(start, end)), despues: preview(block)};
  }

  throw new AppError('INVALID', `Operación desconocida: ${op.op}`);
}

/** Añade la fila del «Registro de cambios» en HTML nativo (sin convertir la página a Markdown). */
export function addHtmlChangelog(html, entry, author) {
  const src = String(html ?? '');
  const rowOf = cells => `<tr>${cells.map(c => `<td>${escHtml(c)}</td>`).join('')}</tr>`;
  if (htmlHeadings(src).some(x => fold(x.text) === fold(CHANGELOG))) {
    const sec = htmlSection(src, CHANGELOG, true);
    const table = tableIn(src, sec.openEnd, sec.end);
    if (table) {
      const news = rowOf(changelogRow(table.rows[0]?.length ? table.rows[0] : CHANGELOG_HEADER, entry, author));
      return src.slice(0, table.insertAt) + news + src.slice(table.insertAt);
    }
    const at = contentEnd(src, sec);
    return `${src.slice(0, at)}\n<p>${escHtml(changelogLine(entry, author))}</p>\n${src.slice(at)}`;
  }
  const thead = `<thead>${rowOf(CHANGELOG_HEADER).replace(/td>/g, 'th>')}</thead>`;
  const tbody = `<tbody>${rowOf(changelogRow(CHANGELOG_HEADER, entry, author))}</tbody>`;
  return `${src.trimEnd()}\n<h2>${CHANGELOG}</h2>\n<table>${thead}${tbody}</table>\n`;
}
