// Utilidades de texto compartidas. Única definición de cada una: no se repiten en otros módulos.

const CLOSE = /--!?>/g; // los dos cierres de un comentario HTML

/** Minúsculas, sin tildes ni caracteres invisibles, para comparar. */
export const fold = s =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase();

/** Como fold, y además colapsa espacios: para comparar títulos y nombres. */
export const foldTitle = s => fold(s).replace(/\s+/g, ' ').trim();

/** Primeros n caracteres Unicode (no parte emojis ni tildes combinadas en pares sustitutos). */
export const cut = (s, n) =>
  Array.from(String(s ?? ''))
    .slice(0, n)
    .join('');

/** Como cut, pero con «…» si se queda algo fuera: para lo que lee el modelo o la persona. */
export const shorten = (s, n) => {
  const text = cut(s, n);
  return text.length < String(s ?? '').length ? text + '…' : text;
};

// Las que escriben los editores visuales en textos en español e inglés. El espacio duro cuenta como un espacio normal.
const HTML_ENTITIES = {
  ...{nbsp: ' ', lt: '<', gt: '>', quot: '"', amp: '&', apos: "'", colon: ':', deg: '°', ordm: 'º', ordf: 'ª'},
  ...{iquest: '¿', iexcl: '¡', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', euro: '€'},
  ...{ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·', times: '×', rarr: '→', larr: '←'},
  ...{uarr: '↑', darr: '↓', harr: '↔', rArr: '⇒', lArr: '⇐', hArr: '⇔', le: '≤', ge: '≥', ne: '≠', asymp: '≈'},
  ...{plusmn: '±', minus: '−', divide: '÷', micro: 'µ', permil: '‰', infin: '∞', copy: '©', reg: '®', trade: '™'},
  ...{sect: '§', para: '¶', cent: '¢', pound: '£', yen: '¥', dagger: '†', szlig: 'ß', sbquo: '‚', bdquo: '„'},
  ...{lsaquo: '‹', rsaquo: '›', acute: '´', uml: '¨', macr: '¯', not: '¬', brvbar: '¦', curren: '¤', check: '✓'},
  ...{ensp: ' ', emsp: ' ', thinsp: ' ', shy: '\u00ad', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f'},
  ...Object.fromEntries(
    Object.entries({acute: ['aeiouAEIOU', '\u0301'], grave: ['aeiouAEIOU', '\u0300'], uml: ['aeiouAEIOU', '\u0308']})
      .concat([
        ['tilde', ['nNaoAO', '\u0303']],
        ['cedil', ['cC', '\u0327']],
      ])
      .flatMap(([name, [letters, mark]]) => Array.from(letters, l => [l + name, (l + mark).normalize('NFC')])),
  ),
};
/** Entidades HTML, con nombre o numéricas, en una sola pasada: «&amp;lt;» da «&lt;», no «<». */
export const decodeHtml = s =>
  String(s ?? '').replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
    if (name) return Object.hasOwn(HTML_ENTITIES, name) ? HTML_ENTITIES[name] : all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    if (code === 160) return ' ';
    if (code === 9 || code === 10 || code === 13) return String.fromCodePoint(code); // tabulador y saltos
    return code < 32 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? all : String.fromCodePoint(code);
  });

/**
 * El mismo HTML con los comentarios y lo que hay dentro de <pre> en blanco, sin mover nada de sitio: un <h2> o una <table>
 * de ejemplo no son de la página. Coste lineal, también con miles de «<!--» sin cerrar.
 */
export function blankCode(html) {
  const src = String(html ?? '');
  const open = /<!--|<pre\b/gi;
  const closers = {'<!--': /--!?>/g, '<pre': /<\/pre\b/gi};
  let out = '',
    pos = 0;
  for (let m; (m = open.exec(src));) {
    const close = closers[m[0].toLowerCase()];
    if (!close) continue;
    close.lastIndex = open.lastIndex;
    const end = close.exec(src);
    if (!end) {
      closers[m[0].toLowerCase()] = null; // no hay más cierres: no se vuelve a buscar
      continue;
    }
    // El cierre del comentario también se borra: un «-->» suelto se leería como parte del título o de la celda.
    const stop = end.index + (m[0] === '<!--' ? end[0].length : 0);
    out += src.slice(pos, m.index) + ' '.repeat(stop - m.index);
    pos = open.lastIndex = stop;
  }
  return out + src.slice(pos);
}

/** El HTML sin sus comentarios, lleven lo que lleven dentro (etiquetas, «>»): no se ven en la página. Coste lineal. */
export function dropHtmlComments(html) {
  const src = String(html ?? '');
  let out = '',
    pos = 0;
  for (let at; (at = src.indexOf('<!--', pos)) >= 0;) {
    CLOSE.lastIndex = at + 4;
    if (!CLOSE.test(src)) break; // sin cerrar: el resto se deja como está
    out += src.slice(pos, at);
    pos = CLOSE.lastIndex;
  }
  return out + src.slice(pos);
}

/** HTML → texto en una línea (extractos, textos alternativos). */
export const htmlToLine = html =>
  decodeHtml(dropHtmlComments(html).replace(/<[^<>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Encabezados <h1>–<h6> de un HTML, en orden: {level, start, end, inner}. Se recorre una sola vez, así que admite los títulos
 * con cientos de caracteres de estilos que deja un procesador de textos sin que miles de «<h1>» sin cerrar cuesten más.
 */
export function headingSpans(html) {
  const out = [];
  let open = null;
  for (const m of html.matchAll(/<(\/?)h([1-6])\b[^<>]{0,2000}>/gi)) {
    if (!m[1]) open = {level: Number(m[2]), start: m.index, from: m.index + m[0].length};
    else if (open?.level === Number(m[2])) {
      const {from, ...h} = open;
      if (m.index - from <= 8000) out.push({...h, end: m.index + m[0].length, inner: html.slice(from, m.index)});
      open = null;
    }
  }
  return out;
}

// Celda sin tablas, listas, títulos ni código dentro: sus párrafos («<td><p>…</p></td>») no parten la fila.
const SIMPLE_CELL = /(<t[dh]\b[^<>]*>)((?:[^<]|<(?!\/?(?:t[dhr]|table|pre|h[1-6]|ul|ol)\b)){0,20000})(?=<\/t[dh]>)/gi;

/**
 * HTML → texto conservando los saltos de los bloques y las columnas de las tablas («a | b»). Con markHeadings,
 * <h1>–<h6> pasan a «# título» de su nivel y <pre> a un bloque ```: un comentario «# …» de un script no es un título.
 */
export function htmlToText(html, {markHeadings = false} = {}) {
  let s = dropHtmlComments(html)
    .replace(
      SIMPLE_CELL,
      (_, cell, text) => cell + text.replace(/(?:<\/?(?:p|div)\b[^<>]*>|<br\s*\/?>|\s)+/gi, ' ').trim(),
    )
    .replace(/<\/t[dh]>\s{0,20}<t[dh]\b[^<>]*>/gi, ' | ')
    // Los saltos entre las etiquetas de una tabla no son renglones en blanco entre sus filas.
    .replace(/(<\/t[dh]>)\s{1,20}(?=<\/tr>)/gi, '$1')
    .replace(/(<tr\b[^<>]*>)\s{1,20}(?=<t[dh]\b)/gi, '$1')
    .replace(/<\/tr>(?:\s|<\/?t(?:head|body|foot)\b[^<>]*>){1,20}/gi, '</tr>');
  if (markHeadings)
    s = s
      .replace(/<h([1-6])\b[^<>]*>\s{0,20}/gi, (_, level) => `\n${'#'.repeat(level)} `)
      .replace(/<pre\b[^<>]*>/gi, '\n```\n')
      .replace(/<\/pre>/gi, '\n```\n');
  s = s.replace(/<(?:br\s*\/?|\/(?:p|li|tr|h[1-6]|pre|div))>/gi, '\n').replace(/<[^<>]+>/g, ' ');
  return decodeHtml(s)
    .split('\n')
    .map(l => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Título Markdown «## texto ##» en tiempo lineal (sin regex con retroceso). Más de 2000 caracteres no es un título. */
export function parseHeading(line) {
  const l = String(line ?? '');
  if (l.length > 2000 || l[0] !== '#') return null;
  let level = 0;
  while (l[level] === '#') level++;
  if (level > 6 || !/\s/.test(l[level] ?? '')) return null;
  const rest = l.slice(level).trim();
  let end = rest.length;
  while (end > 0 && rest[end - 1] === '#') end--;
  // El cierre va separado por un espacio («## Redes ##»): en «## Lenguaje C#» la almohadilla es del título.
  const text = (/\s/.test(rest[end - 1] ?? '') && rest.slice(0, end).trimEnd()) || rest;
  return text ? {nivel: level, texto: text} : null;
}

/**
 * Qué líneas están dentro de un bloque de código (``` o ~~~), vallas incluidas: ahí «#» no es un título ni «|» una tabla.
 * dentro[i] vale false, o el papel de la línea: 'abre', 'codigo' o 'cierra'.
 * Un bloque solo se cierra con la misma valla, igual de larga o más y sin texto detrás. abierto: quedó un bloque sin cerrar.
 */
export function codeBlocks(lines) {
  let fence = null;
  const inCode = lines.map(l => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(l);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
        fence = null;
        return 'cierra';
      }
      return 'codigo';
    }
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) return false;
    fence = m[1];
    return 'abre';
  });
  return {inCode, unclosed: fence !== null};
}

// ---------------------------------------------------------------- HTML que se ejecuta
// Etiquetas que cargan o ejecutan algo, o que cambian la página entera (estilos, formularios, redirecciones).
const ACTIVE_TAG =
  /<\s{0,9}\/?(?:script|object|embed|base|iframe|frame|frameset|applet)\b|<(?:meta|link|form|style)(?=[\s/])[^<>]*[=>]|<(?:form|style)>|<(?:animate\w{0,9}|set)\s[^<>]*\battributename\s*=\s*["']?(?:xlink:)?href\b/gi;
const EVENT = /[\s/"']on[a-z]{3,30}\s{0,9}=/i;
const ACTIVE_URL =
  /(?:\]\(|\]:|<|\b(?:href|src|action|formaction|data|to|from|values)\s{0,9}=)[\s"'<]{0,9}(?:javascript|vbscript|data:(?:text\/html|text\/xml|application\/xhtml\+xml|application\/xml))\s{0,9}[:;,]/gi;

const NAMED_CHARS = {colon: ':', tab: '', newline: '', sol: '/', lpar: '('};
/** Las direcciones como las lee el navegador: entidades resueltas, y sin tabuladores, saltos ni caracteres de control. */
const asUrlText = s =>
  s
    .replace(/&#(?:x0*([0-9a-f]{1,6})|0*(\d{1,7}));?/gi, (_, hex, dec) => {
      const c = hex ? parseInt(hex, 16) : Number(dec);
      return c === 60 || c === 62 ? ' ' : c > 31 && c < 127 ? String.fromCharCode(c) : ''; // &#60; es un «<» que se lee, no una etiqueta
    })
    .replace(/&(colon|tab|newline|sol|lpar);/gi, (_, name) => NAMED_CHARS[name.toLowerCase()])
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\\([:/;,])/g, '$1'); // en Markdown, «javascript\:» es «javascript:»

/**
 * Etiquetas «<x …>» de un texto como las parte el navegador: un «<» o un «>» entre comillas es del atributo. Una sola pasada.
 * Una etiqueta sin cerrar llega hasta el final.
 */
function tagsOf(text) {
  const out = [];
  const start = /<[a-z]/gi;
  for (let m; (m = start.exec(text));) {
    let i = start.lastIndex,
      quote = '';
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '>') break;
      else if ((c === '"' || c === "'") && /[=\s]/.test(text[i - 1])) quote = c;
    }
    out.push(text.slice(m.index, i + 1));
    start.lastIndex = i;
  }
  return out;
}

/** Lo que se ejecutaría en un trozo de HTML sin código de ejemplo. */
function activeIn(text) {
  const handlers = tagsOf(text).filter(t => EVENT.test(t));
  // También sin contar las comillas: en Markdown, una sin pareja no abre un atributo.
  const loose = (text.match(/<[a-z][^<>]*/gi) ?? []).filter(t => EVENT.test(t));
  return [
    ...(text.match(ACTIVE_TAG) ?? []),
    ...(handlers.length > loose.length ? handlers : loose),
    ...(asUrlText(text).match(ACTIVE_URL) ?? []),
  ];
}

// Un bloque HTML no interpreta Markdown: ahí ``` y las comillas invertidas son texto, y lo que parezca código se ejecuta.
const RAW_START =
  /^(?:\s|[-*+>]\s|\d{1,9}[.)]\s)*(?:<(pre|textarea|script|style)\b|(<!--)|<\/?(?:address|article|aside|blockquote|body|center|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|html|iframe|legend|li|link|main|menu|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|title|tr|ul)(?=[\s/>]|$)|<\/?[a-z][^<>]*>\s*$)/i;

/** Quita los tramos `código` de una línea. Una comilla invertida escapada o dentro de una etiqueta no abre ninguno. */
function dropCodeSpans(line) {
  if (!line.includes('`')) return line;
  return line.replace(
    /\\[\\`]|<[a-z][a-z0-9-]{0,30}(?:\s[^<>"'`]{0,300}(?:"[^"]{0,500}"|'[^']{0,500}')){1,20}|(?<!`)(`{1,10})(?!`).{1,500}?(?<!`)\1(?!`)/gi,
    (all, ticks) => (ticks ? ' ' : all),
  );
}

/**
 * Trozos con HTML o enlaces que ejecutan código (script, on…=, javascript:), sin contar el código de ejemplo de un Markdown.
 * html: las líneas son de una página del editor visual, donde las vallas y las comillas invertidas no son código.
 */
export function activeHtml(lines, {html = false} = {}) {
  if (html) return activeIn(lines.join('\n'));
  const out = [];
  let block = []; // líneas seguidas: una etiqueta puede ocupar varias
  const flush = () => {
    if (block.length) out.push(...activeIn(block.join('\n')));
    block = [];
  };
  let fence = null, // {mark}: dentro de un bloque de código
    raw = null, // dentro de un bloque HTML: lo que lo cierra
    inList = false;
  for (const line of lines) {
    if (fence) {
      const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      continue;
    }
    if (!raw) {
      // Con cuatro espacios o más, una valla solo lo es dentro de una lista.
      const m = /^(\s*)(?:(?:[-*+>]|\d{1,9}[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      if (m && (inList || m[1].replace(/\t/g, '    ').length < 4)) {
        flush();
        fence = m[2];
        continue;
      }
      if (/^\s*(?:[-*+]|\d{1,9}[.)])\s/.test(line)) inList = true;
      else if (/^\S/.test(line)) inList = false;
      const start = RAW_START.exec(line);
      if (start) raw = start[1] ? new RegExp(`</${start[1]}\\b`, 'i') : start[2] ? /--!?>/ : /^\s*$/;
    }
    if (raw) {
      block.push(line);
      if (raw.test(line)) raw = null;
      if (!raw && !line.trim()) flush();
    } else if (line.trim()) block.push(dropCodeSpans(line));
    else flush();
  }
  flush();
  return out;
}

/** Títulos de un Markdown ya partido en líneas, sin contar los «#» de los bloques de código. */
export function listHeadings(lines) {
  const {inCode} = codeBlocks(lines);
  return lines.flatMap((l, i) => {
    const t = !inCode[i] && parseHeading(l);
    return t ? [{i, level: t.nivel, text: t.texto}] : [];
  });
}

/**
 * Caracteres que no se ven y pueden esconder texto para el modelo: ancho cero, marcas de dirección, guion opcional, rellenos,
 * etiquetas Unicode y selectores de variación (U+E0000–E0FFF, U+FE00–FE0F). De estos se conserva el que da forma a un emoji.
 */
const INVISIBLE =
  // eslint-disable-next-line no-misleading-character-class
  /[\u{E0000}-\u{E0FFF}\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFEFF\uFFA0\uFFF9-\uFFFB]|(?<=[\uFE0E\uFE0F])[\uFE0E\uFE0F]/gu;
export const stripInvisible = s => String(s ?? '').replace(INVISIBLE, '');

/**
 * Quita los comentarios HTML, que no se ven en la página. Los de un bloque o fragmento de código sí se ven (un
 * server.xml de ejemplo) y se conservan. Recorre el texto una sola vez: con expresiones regulares, una página llena de
 * «<!--» sin cerrar bloqueaba el servidor.
 */
function stripComments(text) {
  if (!text.includes('<!--')) return text;
  const lastClose = Math.max(text.lastIndexOf('-->'), text.lastIndexOf('--!>')); // los dos cierres de HTML
  let fence = null,
    hidden = false,
    start = 0;
  return text
    .split('\n')
    .map(line => {
      const lineStart = start;
      start += line.length + 1;
      if (!hidden) {
        const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
          if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
          return line;
        }
        if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
          fence = m[1];
          return line;
        }
      }
      // Sin cerrar, solo oculta el resto de la página si empieza un bloque HTML; en medio de un párrafo se ve tal cual.
      const first = line.indexOf('<!--');
      const opensBlock =
        first >= 0 && (/^\s*<[a-z/]/i.test(line) || /^\s*(?:(?:[-*+>]|\d{1,9}[.)])\s*)*$/.test(line.slice(0, first)));
      let out = '',
        code = false; // dentro de `código` en esta línea
      for (let i = 0; i < line.length;) {
        if (hidden) {
          CLOSE.lastIndex = i;
          const end = CLOSE.exec(line);
          if (!end) break;
          hidden = false;
          i = CLOSE.lastIndex;
        } else if (!code && line.startsWith('<!--', i) && (lineStart + i < lastClose || opensBlock)) {
          hidden = true;
          i += 4;
        } else {
          if (line[i] === '`') code = !code && line.includes('`', i + 1);
          out += line[i++];
        }
      }
      return out;
    })
    .join('\n');
}

/**
 * Quita lo que una persona no ve en la página pero el modelo sí leería: caracteres invisibles y comentarios HTML. Es la
 * vía típica para esconder instrucciones en un documento (prompt injection indirecta). Los saltos de línea y
 * tabuladores se conservan.
 */
export const sanitizeForModel = s => stripInvisible(stripComments(String(s ?? '')));

const HIDING_STYLE =
  /\sstyle\s*=\s*(?:"[^"]*|'[^']*)(?:display\s*:\s*none|visibility\s*:\s*hidden|(?:font-size|opacity)\s*:\s*0(?![.\d]*[1-9]))/i;
/** ¿Hay elementos que el navegador no enseña (display:none, hidden…)? Su texto sí llega al modelo: se avisa. */
export const hasHiddenText = html =>
  (String(html ?? '').match(/<[a-z][^<>]{0,4000}>/gi) ?? []).some(
    tag => HIDING_STYLE.test(tag) || /\shidden(?=[\s=>/])/i.test(tag.replace(/"[^"]*"|'[^']*'/g, '""')),
  );

/**
 * Dónde está `find` en `text`, sin contar los caracteres invisibles ni distinguir el espacio duro del normal: el modelo
 * copia lo que leyó, que ya no los lleva. Devuelve los tramos [inicio, fin) de `text`.
 */
export function locate(text, find) {
  const positions = []; // posición en text de cada carácter que cuenta
  let plain = '';
  for (let i = 0; i < text.length; i++) {
    const pair = text.charCodeAt(i) === 0xdb40; // primera mitad de una etiqueta Unicode U+E0000–E007F
    if (pair || stripInvisible(text[i]) === '') {
      if (pair) i++;
      continue;
    }
    positions.push(i);
    plain += text[i] === '\u00a0' ? ' ' : text[i];
  }
  const wanted = stripInvisible(find).replace(/\u00a0/g, ' ');
  const out = [];
  if (wanted)
    for (let at = plain.indexOf(wanted); at >= 0; at = plain.indexOf(wanted, at + wanted.length))
      out.push([positions[at], positions[at + wanted.length - 1] + 1]);
  return out;
}
