// Utilidades de texto compartidas. Única definición de cada una: no se repiten en otros módulos.

/** Minúsculas y sin tildes, para comparar. */
export const fold = s =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/** Como fold, y además colapsa espacios: para comparar títulos y nombres. */
export const foldTitle = s => fold(s).replace(/\s+/g, ' ').trim();

/** Primeros n caracteres Unicode (no parte emojis ni tildes combinadas en pares sustitutos). */
export const cut = (s, n) =>
  Array.from(String(s ?? ''))
    .slice(0, n)
    .join('');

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

/** HTML → texto conservando los saltos de los bloques. Con titulos=true, <h1>–<h6> pasan a «# título». */
export function htmlToText(html, {markHeadings = false} = {}) {
  let s = String(html ?? '');
  if (markHeadings) s = s.replace(/<h[1-6]\b[^<>]*>/gi, '\n# ');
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

/** Títulos de un Markdown ya partido en líneas, sin contar los «#» de los bloques de código. */
export function listHeadings(lines) {
  const {inCode} = codeBlocks(lines);
  return lines.flatMap((l, i) => {
    const t = !inCode[i] && parseHeading(l);
    return t ? [{i, level: t.nivel, text: t.texto}] : [];
  });
}

/**
 * Quita lo que una persona no ve en la página pero el modelo sí leería: caracteres de formato invisibles (ancho cero,
 * marcas de dirección, etiquetas Unicode U+E0000–E007F) y comentarios HTML. Es la vía típica para esconder
 * instrucciones en un documento (prompt injection indirecta). Los saltos de línea y tabuladores se conservan.
 */
export const sanitizeForModel = s =>
  String(s ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g, '');
