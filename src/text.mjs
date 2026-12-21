// Utilidades de texto compartidas. Única definición de cada una: no se repiten en otros módulos.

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

const HTML_ENTITIES = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#039;': "'",
  '&amp;': '&',
};
/** Entidades HTML en una sola pasada: «&amp;lt;» da «&lt;», no «<». */
export const decodeHtml = s => String(s ?? '').replace(/&(?:nbsp|lt|gt|quot|amp|#0?39);/g, e => HTML_ENTITIES[e]);

/** HTML → texto en una línea (extractos, textos alternativos). */
export const htmlToLine = html =>
  decodeHtml(String(html ?? '').replace(/<[^<>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

/**
 * HTML → texto conservando los saltos de los bloques y las columnas de las tablas («a | b»). Con markHeadings,
 * <h1>–<h6> pasan a «# título» y <pre> a un bloque ```: un comentario «# …» de un script no es un título.
 */
export function htmlToText(html, {markHeadings = false} = {}) {
  let s = String(html ?? '').replace(/<\/t[dh]>\s{0,20}(?=<t[dh]\b)/gi, ' | ');
  if (markHeadings)
    s = s
      .replace(/<h[1-6]\b[^<>]*>/gi, '\n# ')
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
  const text = rest.slice(0, end).trimEnd() || rest;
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

const ACTIVE =
  /<\s{0,9}\/?(?:script|object|embed|base)\b|<[a-z][^<>]*[\s/"']on[a-z]{3,30}\s{0,9}=|(?:\]\(|\]:|\b(?:href|src|action|formaction|data)\s{0,9}=)[\s"'<]{0,9}(?:javascript|vbscript|data:text\/html)\b/i;

/** Líneas con HTML o enlaces que ejecutan código (script, on…=, javascript:), sin contar el código de ejemplo. */
export function activeHtml(lines) {
  const {inCode} = codeBlocks(lines);
  return lines.filter(
    (l, i) =>
      !inCode[i] &&
      ACTIVE.test(
        l
          .replace(/(`{1,3})[^`]{1,500}\1/g, ' ')
          .replace(/&#(x[0-9a-f]{1,6}|\d{1,7});?/gi, (m, n) => {
            const c = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n);
            return c > 31 && c < 127 ? String.fromCharCode(c) : '';
          })
          .replace(/&colon;/gi, ':'),
      ),
  );
}

/** Títulos de un Markdown ya partido en líneas, sin contar los «#» de los bloques de código. */
export function listHeadings(lines) {
  const {inCode} = codeBlocks(lines);
  return lines.flatMap((l, i) => {
    const t = !inCode[i] && parseHeading(l);
    return t ? [{i, level: t.nivel, text: t.texto}] : [];
  });
}

/** Caracteres de formato invisibles: ancho cero, marcas de dirección, guion opcional y etiquetas Unicode U+E0000–E007F. */
const INVISIBLE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/gu;
export const stripInvisible = s => String(s ?? '').replace(INVISIBLE, '');

/**
 * Quita los comentarios HTML, que no se ven en la página. Los de un bloque o fragmento de código sí se ven (un
 * server.xml de ejemplo) y se conservan. Recorre el texto una sola vez: con expresiones regulares, una página llena de
 * «<!--» sin cerrar bloqueaba el servidor.
 */
const CLOSE = /--!?>/g;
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
