import {AppError} from './errors.mjs';
import {codeBlocks, decodeHtml, foldTitle as fold, listHeadings as headings, locate} from './text.mjs';

export const CHANGELOG = 'Registro de cambios';
export const CHANGELOG_HEADER = ['Fecha', 'Autor', 'Ticket', 'Cambio', 'Cómo deshacerlo'];

// ---------------------------------------------------------------- Qué cambia de verdad (O(N) lineal, calculado)
const isTableRow = l => /^\s*\|/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l);
const isHeadingLine = l => /^#{1,6}\s/.test(l);
const firstCell = l =>
  String(l.split('|')[1] ?? '')
    .trim()
    .toLowerCase();
const multiset = arr => {
  const m = new Map();
  for (const l of arr) if (l.trim()) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
};
const subtractMultiset = (a, b) => {
  const out = [];
  for (const [l, n] of a) for (let i = 0; i < n - (b.get(l) ?? 0); i++) out.push(l);
  return out;
};

// Las líneas de código se marcan con \0: un comentario «# …» no es un título ni una tubería «| …» una fila.
const markCodeLines = md => {
  const ls = md.split('\n'),
    {inCode} = codeBlocks(ls);
  return ls.map((l, i) => (inCode[i] && l.trim() ? '\0' + l : l));
};

/** Primer salto o repetición en los títulos numerados del mismo nivel («Paso 4» y después «Paso 6»). */
function stepJump(md) {
  let last = null;
  for (const h of headings(md.split('\n'))) {
    const m = /^(paso|fase|step)\s+(\d{1,3})\b/i.exec(h.text);
    if (!m) continue;
    const n = Number(m[2]);
    if (last && last.level === h.level && n !== last.n + 1 && n !== 1)
      return `«${m[1]} ${last.n}» y después «${m[1]} ${n}»`;
    last = {level: h.level, n};
  }
  return null;
}

/** Pasos numerados repetidos o en orden inverso dentro de un mismo procedimiento, que before no tenía así. */
export function brokenSteps(before, after) {
  const read = md => {
    const out = new Set(),
      runs = new Map();
    for (const h of headings(String(md ?? '').split('\n'))) {
      const m = /^(?:paso|fase|step)\s+(\d{1,3})\b[\s.:)–—-]*(.*)$/i.exec(h.text);
      if (!m) continue;
      const n = Number(m[1]);
      let run = runs.get(h.level);
      if (!run || (n === 1 && run.last !== 1)) runs.set(h.level, (run = {last: 0, text: '', titles: new Map()}));
      const title = fold(m[2]);
      if (title && run.titles.has(title)) out.add(`«${run.titles.get(title)}» y «${h.text}» son el mismo paso`);
      else if (n <= run.last) out.add(`«${h.text}» va después de «${run.text}»`);
      if (title && !run.titles.has(title)) run.titles.set(title, h.text);
      run.last = n;
      run.text = h.text;
    }
    return out;
  };
  const old = read(before);
  return [...read(after)].filter(x => !old.has(x));
}

/** Secciones que proposed cambiaba respecto a original y que en final vuelven a estar como en original. */
export function lostSections(original, proposed, final) {
  const read = md => {
    const lines = String(md ?? '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    const heads = headings(lines);
    const out = new Map([
      [
        '(inicio de la página)',
        lines
          .slice(0, heads[0]?.i ?? lines.length)
          .join('\n')
          .trim(),
      ],
    ]);
    heads.forEach((h, i) => {
      const body = lines
        .slice(h.i + 1, heads[i + 1]?.i ?? lines.length)
        .join('\n')
        .trim();
      if (fold(h.text) !== fold(CHANGELOG)) out.set(h.text, (out.has(h.text) ? out.get(h.text) + '\n\n' : '') + body);
    });
    return out;
  };
  const [o, p, f] = [original, proposed, final].map(read);
  return [...new Set([...o.keys(), ...p.keys()])].filter(k => p.get(k) !== o.get(k) && f.get(k) === o.get(k));
}

/** finds: textos que las operaciones replace_text citan expresamente (para distinguir modificar una fila de perderla). */
export function analyzeChange(before, after, finds = []) {
  const A = multiset(markCodeLines(before)),
    D = multiset(markCodeLines(after));
  const removedLines = subtractMultiset(A, D),
    added = subtractMultiset(D, A);
  const total = [...A.values()].reduce((x, y) => x + y, 0);
  const removedRowLines = removedLines.filter(isTableRow),
    addedRows = added.filter(isTableRow);
  const byFirstCell = new Map();
  for (const x of addedRows) {
    const c = firstCell(x);
    if (c && !byFirstCell.has(c)) byFirstCell.set(c, x);
  }
  const modifiedRows = [],
    unmatched = [];
  for (const l of removedRowLines) {
    const c = firstCell(l);
    if (c && byFirstCell.has(c)) modifiedRows.push([l, byFirstCell.get(c)]);
    else unmatched.push(l);
  }
  // Una fila citada expresamente en un replace_text y sustituida en su sitio por otra del mismo número de columnas es una
  // modificación (p. ej. renombrar el equipo de la primera celda), no un borrado. Reescribir la tabla entera no cuenta.
  const removedRows = [];
  if (unmatched.length) {
    const a = markCodeLines(before),
      d = markCodeLines(after);
    let start = 0,
      end = 0;
    while (start < a.length && start < d.length && a[start] === d[start]) start++;
    while (end < a.length - start && end < d.length - start && a[a.length - 1 - end] === d[d.length - 1 - end]) end++;
    const used = new Set(modifiedRows.map(([, u]) => u));
    const candidates = d
      .slice(start, d.length - end)
      .filter(l => isTableRow(l) && addedRows.includes(l) && !used.has(l));
    for (const l of unmatched) {
      // Solo si ese replace_text cita una única fila: sustituir una tabla entera no es modificar filas.
      // Vale citar la fila entera o un trozo de ella (p. ej. dos primeras celdas): lo que no vale es sustituir varias filas.
      const cited = finds.some(f => {
        const s = String(f);
        const fl = s.split('\n').filter(isTableRow);
        if (fl.length > 1) return false;
        if (!s.includes('\n')) return l.includes(s.trim()) || s.includes(l.trim());
        return fl.length === 1 && (l.includes(fl[0].trim()) || s.includes(l.trim()));
      });
      const k = !cited ? -1 : candidates.findIndex(x => columns(x).length === columns(l).length);
      if (k >= 0) modifiedRows.push([l, candidates.splice(k, 1)[0]]);
      else removedRows.push(l);
    }
  }
  // Un encabezado que desaparece y otro del mismo nivel que aparece es un cambio de título, no un borrado de sección.
  const level = l => l.match(/^#+/)[0].length;
  const addedHeadings = added.filter(isHeadingLine);
  const renamed = [],
    removedSections = [];
  for (const l of removedLines.filter(isHeadingLine)) {
    const i = addedHeadings.findIndex(h => level(h) === level(l));
    if (i < 0) removedSections.push(l.replace(/^#+\s*/, ''));
    else renamed.push([l, addedHeadings.splice(i, 1)[0]]);
  }
  const warnings = renamed.map(
    ([a, b]) => `Cambia el título «${a.replace(/^#+\s*/, '')}» por «${b.replace(/^#+\s*/, '')}».`,
  );
  for (const [l, updated] of modifiedRows) {
    warnings.push(
      `Aviso: modifica una fila que ya existía, de «${l.trim()}» a «${updated.trim()}». Es lo correcto si se pidió cambiar ese dato; solo si se pidió añadir otra fila sin tocar esta, usa add_table_row.`,
    );
  }
  if (removedRows.length) {
    warnings.push(
      `Aviso: elimina ${removedRows.length} fila(s) de tabla: ${removedRows
        .slice(0, 10)
        .map(l => '«' + l.trim().slice(0, 80) + '»')
        .join(', ')}${removedRows.length > 10 ? ` y ${removedRows.length - 10} más` : ''}.`,
    );
  }
  const jump = stepJump(after);
  if (jump && jump !== stepJump(before))
    warnings.push(`La numeración de los pasos salta: ${jump}. Corrígela si no es a propósito.`);
  const imagesIn = l => (l[0] === '\0' ? [] : (l.match(/!\[[^[\]]{0,300}\]\([^()]{0,500}\)/g) ?? []));
  const keptImages = new Set(after.split('\n').flatMap(imagesIn));
  const removedImages = removedLines.flatMap(imagesIn).filter(i => !keptImages.has(i));
  if (removedImages.length)
    warnings.push(
      `Quita ${removedImages.length} captura(s) de la página: ${removedImages.map(i => `«${i.slice(2, i.indexOf(']')) || 'sin descripción'}»`).join(', ')}.`,
    );
  // Órdenes que dejan de estar en la página: sirven para avisar de las demás páginas que aún las tienen.
  const removedCode = [
    ...new Set(
      removedLines.flatMap(l =>
        l[0] === '\0' ? [l.slice(1).trim()] : [...l.matchAll(/(?<!`)`([^`]{8,300})`(?!`)/g)].map(m => m[1].trim()),
      ),
    ),
  ]
    .filter(
      c =>
        c.length >= 8 && c.length <= 500 && /[\s/._-]/.test(c) && /[a-z]{3}/i.test(c) && !/^(#|\/\/|```|~~~)/.test(c),
    )
    .slice(0, 50)
    .filter(c => !after.includes(c));
  const otherLines = removedLines.length - removedRowLines.length - removedSections.length - renamed.length;
  if (otherLines > 0) warnings.push(`Quita o cambia ${otherLines} línea(s) de texto.`);
  return {
    lineas_anadidas: added.length,
    lineas_quitadas: removedLines.length,
    de_un_total_de: total,
    secciones_eliminadas: removedSections,
    ordenes_quitadas: removedCode,
    filas_borradas: removedRows.map(l => l.trim()),
    avisos: warnings,
    // Sustituir un script o un apartado por otra versión de tamaño parecido no es borrar; quitar sin poner, sí.
    destructivo:
      removedSections.length > 0 ||
      (removedLines.length > Math.max(8, 0.4 * total) && added.length < 0.8 * removedLines.length),
  };
}

// «\n» que son parte del texto: rutas de Windows (C:\nginx), `código` y cadenas entre comillas (printf "a\nb").
const LITERAL_NEWLINE =
  /(?<![A-Za-z])[A-Za-z]:\\[^\s"'`]{0,300}|`[^`]{1,500}`|"[^"]{1,500}"|(?<![\p{L}\d])'[^']{1,500}'(?![\p{L}\d])|\\n/gu;
// Un texto entero que llega con los saltos escritos (JSON escapado dos veces): lleva párrafos, bloques o listas.
const ESCAPED_TEXT = /\\n(?:\\n|```|~~~|[-*+] |\d{1,3}[.)] |#{1,6} |\|)/;

// Convierte «\n» literales cuando no hay saltos reales y corrige guiones largos («—flag») en bloques de código o flags CLI.
export const normalizeLineBreaks = t => {
  if (typeof t !== 'string') return t;
  // Lo que no se ve en la propuesta no se guarda: etiquetas Unicode y marcas que invierten el orden del texto.
  t = t.replace(/[\u{E0000}-\u{E0FFF}\u202A-\u202E\u2066-\u2069]/gu, '');
  const s =
    t.includes('\n') || !t.includes('\\n')
      ? t
      : ESCAPED_TEXT.test(t)
        ? t.replace(/\\n/g, '\n')
        : t.replace(LITERAL_NEWLINE, m => (m === '\\n' ? '\n' : m));
  const ls = s.split('\n'),
    {inCode} = codeBlocks(ls);
  return ls
    .map((line, i) => {
      if (inCode[i])
        return /^\s*(```|~~~)/.test(line) ? line : line.replace(/(^|[\s(])[\u2014\u2013](?=[a-zA-Z0-9])/g, '$1--');
      return (
        line
          .replace(/`[^`\n]+`/g, seg => seg.replace(/([\s`(])[\u2014\u2013](?=[a-zA-Z0-9])/g, '$1--'))
          // Una raya que se cierra más adelante («el equipo —web-01— está…») es un inciso, no una opción.
          .replace(
            /(^|[\s(])[\u2014\u2013](?=[a-z0-9]+(?:-[a-z0-9]+|=))(?![^\u2014\u2013\n]{1,300}(?<=[^\s(])[\u2014\u2013](?=$|[\s.,;:)?!]))/gi,
            '$1--',
          )
      );
    })
    .join('\n');
};

// Imagen en Markdown (![alt](src "título")) o en HTML (<img …>). Cada tramo tiene tope y excluye su propio comienzo:
// con texto hostil el coste sigue siendo lineal (test/hostile.mjs).
const IMAGE =
  /!\[([^[\]\n]{0,500})\]\(\s{0,5}<?([^()<>\s]{0,2000})>?(?:\s{1,5}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'))?\s{0,5}\)|<img\b[^<>\n]{0,3000}>/gi;
const imgAttr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return decodeHtml(m?.[1] ?? m?.[2] ?? '');
};

/**
 * Sustituye cada imagen fuera de los bloques y fragmentos de código por lo que devuelva `fn({alt, src})`;
 * si devuelve undefined, la imagen queda igual.
 */
export function mapImages(markdown, fn) {
  const lines = String(markdown ?? '').split('\n');
  const {inCode} = codeBlocks(lines);
  return lines
    .map((line, i) =>
      inCode[i]
        ? line
        : line
            .split(/(`[^`]+`)/)
            .map((part, k) =>
              k % 2
                ? part
                : part.replace(IMAGE, (all, alt, src) => {
                    const img = src === undefined ? {alt: imgAttr(all, 'alt'), src: imgAttr(all, 'src')} : {alt, src};
                    return fn(img) ?? all;
                  }),
            )
            .join(''),
    )
    .join('\n');
}

/** Lo mismo en el HTML del editor visual, donde una comilla invertida es texto y no abre código. */
export const mapHtmlImages = (html, fn) =>
  String(html ?? '').replace(/<img\b[^<>]*>/gi, tag => fn({alt: imgAttr(tag, 'alt'), src: imgAttr(tag, 'src')}) ?? tag);

// ---------------------------------------------------------------- Markdown por secciones
const QUOTES = {'«': '»', '"': '"', "'": "'", '`': '`', '“': '”'};
/** Título tal como lo escribe un modelo («## Red ##», «"Red"») → «Red». Las comillas solo sobran si lo envuelven entero. */
export const cleanHeading = h => {
  let s = String(h ?? '')
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/\s#+$/, '')
    .trim();
  while (s.length > 2 && QUOTES[s[0]] === s.at(-1) && !s.slice(1, -1).includes(s.at(-1))) s = s.slice(1, -1).trim();
  return s;
};
// «capítulo Redes» → «Redes», pero «Capítulo 5» y «Capítulo IV» son el nombre completo.
export const cleanBook = s =>
  cleanHeading(s)
    .replace(/^(?:libro|book)\s+(?!\d|[ivxlc]+\b)/i, '')
    .trim();
export const cleanChapter = s =>
  cleanHeading(s)
    .replace(/^(?:cap[ií]tulo|chapter)\s+(?!\d|[ivxlc]+\b)/i, '')
    .trim();

/**
 * Localiza un título entre los de la página ({level, text}, en orden) y el que cierra su sección. Si se repite, hay que dar
 * el del apartado superior: «Norte > Puertos». first: vale el primero (lo que busca el propio servidor).
 */
export function pickSection(titles, wanted, {first = false} = {}) {
  wanted = cleanHeading(wanted);
  const parents = [];
  const hs = titles.map(h => {
    while (parents.length && parents.at(-1).level >= h.level) parents.pop();
    parents.push(h);
    return {...h, ruta: parents.map(x => x.text).join(' > ')};
  });
  const w = fold(wanted);
  const matchers = [
    x => fold(cleanHeading(x.text)) === w,
    x => fold(x.ruta) === w || fold(x.ruta).endsWith(' > ' + w),
    x => fold(x.text).includes(w),
  ];
  const hits = matchers.map(f => hs.filter(f)).find(x => x.length) ?? [];
  if (!hits.length)
    throw new AppError(
      'SECTION_NOT_FOUND',
      `No hay una sección «${wanted}». Usa uno de estos títulos exactos (sin #): ${
        hs
          .map(x => x.text)
          .filter(Boolean)
          .join(', ') || 'ninguno'
      }. Si la información pertenece a otro equipo, busca su página.`,
    );
  if (hits.length > 1 && !first)
    throw new AppError(
      'AMBIGUOUS',
      `Hay ${hits.length} secciones que encajan con «${wanted}»: ${hits.map(x => `«${x.ruta}»${x.i === undefined ? '' : ` (línea ${x.i + 1})`}`).join(', ')}. Repite con el título completo tal como aparece aquí, sin la línea. Si no sabes cuál es, pregunta a la persona; si los títulos son idénticos, usa replace_text.`,
    );
  const h = hits[0];
  const isLog = fold(h.text) === fold(CHANGELOG);
  const next = hs
    .slice(hs.indexOf(h) + 1)
    .find(x => x.level <= h.level || (!isLog && fold(x.text) === fold(CHANGELOG)));
  return {h, next};
}

function section(lines, wanted, first = false) {
  const {h, next} = pickSection(headings(lines), wanted, {first});
  return {start: h.i, end: next ? next.i : lines.length, level: h.level, title: h.text};
}

const trimEnd = (lines, from, to) => {
  let e = to;
  while (e > from + 1 && !lines[e - 1].trim()) e--;
  return e;
};
const cell = v =>
  String(v ?? '')
    .replace(/(?<!\\)\|/g, '\\|') // la que ya venía escapada («ps \| grep», copiada de read_page) se queda igual
    .replace(/\r?\n/g, ' ')
    .trim();
const row = cells => `| ${cells.map(cell).join(' | ')} |`;
export const isTableLine = l => /^\s*\|.*\S/.test(l);
/** Línea que separa la cabecera de una tabla: «| --- | :-: |», también sin tuberías exteriores o con un solo guion. */
export const isSeparator = l => l.includes('|') && /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(l.trim());
export const columns = l =>
  l
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim());

function tableIn(lines, sec) {
  const {inCode} = codeBlocks(lines);
  for (let i = sec.start + 1; i < sec.end; i++) {
    if (!inCode[i] && lines[i].includes('|') && i + 1 < sec.end && isSeparator(lines[i + 1])) {
      let e = i + 2;
      while (e < sec.end && !inCode[e] && lines[e].includes('|')) e++; // la última tubería es opcional
      return {header: columns(lines[i]), first: i + 2, last: e};
    }
  }
  return null;
}

/** Recorta solo lo que se ENSEÑA (lo que se guarda va completo) y lo dice claramente. */
export const previewText = (s, n) => {
  const a = Array.from(String(s));
  return a.length <= n
    ? a.join('')
    : a.slice(0, n).join('') +
        `\n… [vista previa recortada: se muestran ${n} de ${a.length} caracteres; se guardará el texto completo]`;
};

/** Filas de datos de un Markdown de tabla que encajan con la cabecera (sin separador ni cabecera repetida), o null. */
export function tableRowsIn(md, header) {
  const ls = String(md)
    .trim()
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!ls.length || !ls.every(l => l.startsWith('|'))) return null;
  const h = fold(header.join('|'));
  const rows = ls
    .filter(l => !isSeparator(l))
    .map(columns)
    .filter(c => fold(c.join('|')) !== h);
  return rows.length && rows.every(c => c.length === header.length) ? rows : null;
}

/** Quita la primera línea si repite el título de la sección: el título ya lo pone la operación. */
export function stripRepeatedHeading(markdown, heading) {
  const ls = markdown.trim().split('\n'),
    t = headings(ls.slice(0, 1))[0];
  return t && fold(t.text) === fold(heading) && ls.slice(1).some(l => l.trim()) ? ls.slice(1).join('\n') : markdown;
}

/** El texto nuevo no puede traer un apartado que sigue estando en la página. */
export function checkDuplicateHeadings(inserted, keptTitles) {
  const existing = new Set(keptTitles.map(fold));
  const dup = headings(inserted).find(h => existing.has(fold(h.text)));
  if (dup)
    throw new AppError(
      'DUPLICATE_SECTION',
      `El texto nuevo repite el apartado «${dup.text}», que sigue estando en la página. Si quieres sustituir también ese apartado, añade hasta="${dup.text}" en replace_section; si no, quítalo del texto nuevo.`,
    );
}

/** Aplica una operación sobre las líneas y devuelve {lines, antes, despues} para la vista previa. */
export function applyOp(lines, op, internal = false) {
  const excerpt = (ls, a, b) => previewText(ls.slice(a, b).join('\n'), 6000);
  if (op.op === 'replace_text') {
    const text = lines.join('\n');
    if (!op.find) throw new AppError('INVALID', 'replace_text requiere «find».');
    let n = text.split(op.find).length - 1;
    if (!n) {
      const spans = locate(text, op.find);
      n = spans.length;
      if (n) op = {...op, find: text.slice(...spans[0])};
    }
    if (n > 1) {
      const where = [...new Set(lines.filter(l => l.includes(op.find)))];
      throw new AppError(
        'AMBIGUOUS',
        `El texto «${op.find}» aparece ${n} veces, ${where.length > 5 ? 'entre ellas en estas líneas' : 'en estas líneas'}:\n${where.slice(0, 5).join('\n')}\n` +
          'Copia en find una línea entera distinta, o varias líneas seguidas (el bloque completo del script o comando) para cambiarlas de una vez.',
      );
    }
    if (!n) throw new AppError('AMBIGUOUS', `No se encuentra el texto «${op.find}» en la página.`);
    const pos = text.indexOf(op.find);
    const out = (text.slice(0, pos) + String(op.replace ?? '') + text.slice(pos + op.find.length)).split('\n');
    const at = text.slice(0, pos).split('\n').length - 1;
    // En una fila, la cabecera dice qué es cada dato: una clave bajo «Contraseña» no lleva la etiqueta al lado.
    let top = at;
    while (top > 0 && out[top].includes('|') && !isSeparator(out[top])) top--; // también sin tuberías exteriores
    const header = top > 0 && top < at && isSeparator(out[top]) ? out[top - 1] : null;
    return {
      lines: out,
      ...(header ? {filas: [header, out[at]].map(l => row(columns(l)))} : {}),
      antes: excerpt(lines, at, at + op.find.split('\n').length),
      despues: excerpt(out, at, at + String(op.replace ?? '').split('\n').length),
    };
  }
  if (op.op === 'append') {
    const hs = headings(lines);
    const log = hs.find(h => fold(h.text) === fold(CHANGELOG));
    const at = log ? log.i : lines.length;
    const add = ['', ...op.markdown.trim().split('\n'), ''];
    const out = [...lines.slice(0, at), ...add, ...lines.slice(at)];
    return {lines: out, antes: '(final del documento)', despues: previewText(op.markdown.trim(), 6000)};
  }
  if (op.op === 'add_section') {
    const title = cleanHeading(op.heading);
    if (!title) throw new AppError('INVALID', 'add_section requiere un título de sección.');
    if (!internal && fold(title) === fold(CHANGELOG))
      throw new AppError('USE_CHANGELOG', 'El «Registro de cambios» se gestiona automáticamente con changelog.');
    op = {...op, markdown: stripRepeatedHeading(op.markdown, title)};
    const hs = headings(lines);
    if (hs.some(h => fold(h.text) === fold(title))) {
      throw new AppError(
        'SECTION_EXISTS',
        `La sección «${title}» ya existe en la página; usa append_to_section, add_table_row o replace_section sobre ella.`,
      );
    }
    const lvl = Math.min(4, Math.max(2, op.level ?? 2));
    const prefix = '#'.repeat(lvl);
    const log = hs.find(h => fold(h.text) === fold(CHANGELOG));
    const at = log ? log.i : lines.length;
    const before = lines.slice(0, at);
    while (before.length && !before[before.length - 1].trim()) before.pop();
    const block = [`${prefix} ${title}`, '', ...op.markdown.trim().split('\n'), ''];
    const add = before.length ? ['', ...block] : block;
    const out = [...before, ...add, ...lines.slice(at)];
    return {
      lines: out,
      antes: '(sección nueva)',
      despues: previewText(`${prefix} ${title}\n\n${op.markdown.trim()}`, 6000),
    };
  }

  let sec;
  try {
    sec = section(lines, op.heading, internal);
  } catch (e) {
    if (e?.code === 'SECTION_NOT_FOUND' && op.op === 'append_to_section' && op.crear_seccion === true) {
      return applyOp(lines, {op: 'add_section', heading: op.heading, markdown: op.markdown}, internal);
    }
    throw e;
  }

  if (!internal && fold(sec.title) === fold(CHANGELOG)) {
    throw new AppError(
      'USE_CHANGELOG',
      'El «Registro de cambios» no se edita con operations: usa el parámetro changelog (cambio, ticket, motivo, deshacer); la fecha y el autor los pone el sistema.',
    );
  }
  if (op.op === 'add_table_row') {
    const t = tableIn(lines, sec);
    if (!t)
      throw new AppError(
        'NO_TABLE',
        lines.slice(sec.start, sec.end).some(l => /<table\b/i.test(l))
          ? `La tabla de «${sec.title}» está en HTML (viene del editor visual). Añade la fila con replace_text: en find, la última fila <tr>…</tr> tal como sale en read_page; en replace, esa misma fila y detrás la nueva.`
          : `La sección «${sec.title}» no tiene una tabla.`,
      );
    const singleCell = op.row?.length === 1 && t.header.length > 1 ? columns(op.row[0]) : null; // «3 | 30 | Cámara» en una sola celda
    if (singleCell?.length === t.header.length) op = {...op, row: singleCell.map(c => c.replace(/\\\|/g, '|'))};
    if (!Array.isArray(op.row) || op.row.length !== t.header.length) {
      throw new AppError(
        'INVALID',
        `La tabla de «${sec.title}» tiene ${t.header.length} columnas (${t.header.join(', ')}); la fila debe tener las mismas. Si estos datos no encajan en esta tabla, probablemente pertenecen a otra página: revisa los demás resultados de la búsqueda.`,
      );
    }
    const out = [...lines.slice(0, t.last), row(op.row), ...lines.slice(t.last)];
    // Otra fila con la misma primera celda (la IP que ya estaba como «libre»): no se impide, se avisa.
    const key = fold(String(op.row[0]));
    const same = key && lines.slice(t.first, t.last).find(l => fold(columns(l)[0] ?? '') === key);
    return {
      lines: out,
      filas: [row(t.header), row(op.row)],
      ...(same ? {repetidas: [same.trim()]} : {}),
      antes: excerpt(lines, sec.start, trimEnd(lines, sec.start, sec.end)),
      despues: excerpt(out, sec.start, trimEnd(out, sec.start, sec.end + 1)),
    };
  }
  if (op.op === 'append_to_section' && op.al_principio) {
    const out = [
      ...lines.slice(0, sec.start + 1),
      '',
      ...op.markdown.trim().split('\n'),
      ...lines.slice(sec.start + 1),
    ];
    const end = sec.start + 2 + op.markdown.trim().split('\n').length;
    if (out[end]?.trim()) out.splice(end, 0, '');
    return {
      lines: out,
      antes: excerpt(lines, sec.start, trimEnd(lines, sec.start, sec.end)),
      despues: excerpt(out, sec.start, trimEnd(out, sec.start, sec.end + out.length - lines.length)),
    };
  }
  if (op.op === 'append_to_section') {
    const t = tableIn(lines, sec);
    const rows = t && !op.formato_libre ? tableRowsIn(op.markdown, t.header) : null;
    if (rows) {
      let ls = lines;
      const checkedRows = [row(t.header), ...rows.map(row)];
      const repeated = [];
      for (const f of rows) {
        const r = applyOp(ls, {op: 'add_table_row', heading: op.heading, row: f}, internal);
        repeated.push(...(r.repetidas ?? []));
        ls = r.lines;
      }
      const s2 = section(ls, op.heading, internal);
      return {
        lines: ls,
        filas: checkedRows,
        ...(repeated.length ? {repetidas: repeated} : {}),
        antes: excerpt(lines, sec.start, trimEnd(lines, sec.start, sec.end)),
        despues: excerpt(ls, s2.start, trimEnd(ls, s2.start, s2.end)),
      };
    }
    if (t && !op.formato_libre && !op.markdown.trim().split('\n').every(isTableLine)) {
      throw new AppError(
        'USE_TABLE_ROW',
        `La sección «${sec.title}» tiene una tabla con columnas: ${t.header.join(' | ')}. Para añadir un elemento usa add_table_row con esas ${t.header.length} columnas, en ese orden, p. ej. {"op":"add_table_row","heading":"${sec.title}","row":[${t.header.map(h => JSON.stringify('<' + h + '>')).join(',')}]}. Si de verdad quieres texto fuera de la tabla, repite con formato_libre=true (va al final de la sección) o con al_principio=true (justo debajo del título).`,
      );
    }
    const e = trimEnd(lines, sec.start, sec.end);
    const newLines = op.markdown.trim().split('\n');
    const isListItem = l => /^\s*(\d+[.)]|[-*+])\s/.test(l ?? '');
    const add = isListItem(lines[e - 1]) && isListItem(newLines[0]) ? newLines : ['', ...newLines];
    const out = [...lines.slice(0, e), ...add, ...lines.slice(e)];
    // El final de una sección con subapartados cae dentro del último: se dice, para que no acabe donde no toca.
    const sub = headings(lines.slice(0, e)).findLast(h => h.i > sec.start);
    return {
      lines: out,
      antes: excerpt(lines, sec.start, e),
      despues: excerpt(out, sec.start, e + add.length),
      ...(sub ? {dentro_de: sub.text} : {}),
    };
  }
  const titlesOf = ls => headings(ls).map(h => h.text);
  if (op.op === 'replace_section' && op.hasta) {
    // Un procedimiento repartido en varios apartados (Paso 1 … Paso 6) por otro, aunque el nuevo tenga más o menos.
    const last = section(lines, op.hasta);
    if (last.start < sec.start)
      throw new AppError(
        'INVALID',
        `«${last.title}» va antes que «${sec.title}»: pon en heading el primero y en hasta el último.`,
      );
    const end = sec.level < last.level ? last.end : Math.max(sec.end, last.end);
    const log = headings(lines).find(h => fold(h.text) === fold(CHANGELOG));
    if (!internal && log && log.i >= sec.start && log.i < end)
      throw new AppError(
        'USE_CHANGELOG',
        'El tramo incluye el «Registro de cambios», que no se sustituye: pon en hasta el apartado anterior.',
      );
    const body = [...op.markdown.trim().split('\n'), ''];
    checkDuplicateHeadings(body, titlesOf([...lines.slice(0, sec.start), ...lines.slice(end)]));
    const out = [...lines.slice(0, sec.start), ...body, ...lines.slice(end)];
    return {
      lines: out,
      antes: excerpt(lines, sec.start, end),
      despues: excerpt(out, sec.start, sec.start + body.length),
    };
  }
  if (op.op === 'remove_section') {
    const out = [...lines.slice(0, sec.start), ...lines.slice(sec.end)];
    const rest = stripChangelog(out).lines.filter(l => l.trim());
    if (rest.length < 3)
      throw new AppError(
        'DESTRUCTIVE',
        `Quitar la sección «${sec.title}» dejaría la página prácticamente vacía. Si quieres enviar la página entera a la papelera, usa propose_delete_page (si está activado) o pídeselo al responsable del libro.`,
      );
    return {
      lines: out,
      antes: excerpt(lines, sec.start, trimEnd(lines, sec.start, sec.end)),
      despues: '(sección eliminada)',
      seccion: sec.title,
    };
  }
  if (op.op === 'replace_section') {
    const body = ['', ...stripRepeatedHeading(op.markdown, sec.title).trim().split('\n'), ''];
    checkDuplicateHeadings(body, titlesOf([...lines.slice(0, sec.start + 1), ...lines.slice(sec.end)]));
    const out = [...lines.slice(0, sec.start + 1), ...body, ...lines.slice(sec.end)];
    return {
      lines: out,
      antes: excerpt(lines, sec.start, sec.end),
      despues: excerpt(out, sec.start, sec.start + 1 + body.length),
    };
  }
  throw new AppError('INVALID', `Operación desconocida: ${op.op}`);
}

const CHANGE_DESCRIPTIONS = {
  add_table_row: o => `Fila añadida en «${cleanHeading(o.heading)}»: ${o.row[0]}`,
  append_to_section: o => `Texto añadido en «${cleanHeading(o.heading)}»`,
  add_section: o => `Sección «${cleanHeading(o.heading)}» añadida`,
  replace_section: o => `Sección «${cleanHeading(o.heading)}» actualizada`,
  remove_section: o => `Sección «${cleanHeading(o.heading)}» eliminada`,
  replace_text: () => 'Texto corregido', // sin citarlo: puede ser justo una contraseña que se está quitando
  append: () => 'Texto añadido al final',
};
/** Fila que un modelo manda para el «Registro de cambios»: se aprovecha lo que describe; la fecha y el autor los pone el servidor. */
export function takeChangelogRows(operations) {
  const rows = operations.filter(o => o.op === 'add_table_row' && fold(cleanHeading(o.heading)) === fold(CHANGELOG));
  if (!rows.length) return {operations, fromRow: null};
  const r = rows[0].row;
  return {
    operations: operations.filter(o => !rows.includes(o)),
    fromRow:
      r.length === CHANGELOG_HEADER.length
        ? Object.fromEntries(
            [
              ['ticket', given(r[2])],
              ['cambio', given(r[3])],
              ['deshacer', given(r[4]).slice(0, 300)],
            ].filter(([, v]) => v),
          )
        : {},
  };
}

/** Descripción del cambio a partir de las operaciones, sin añadir nada que no esté en ellas. */
export const describeChange = (operations, renamedTo, chapterTarget) =>
  [
    ...operations.map(o => CHANGE_DESCRIPTIONS[o.op](o)),
    ...(renamedTo ? [`Página renombrada a «${renamedTo}»`] : []),
    ...(chapterTarget ? [`Página movida al capítulo «${chapterTarget.chapter_name}»`] : []),
  ]
    .join('; ')
    .slice(0, 1000);

/** Celda vacía del «Registro de cambios». */
const EMPTY = '-';
// Un modelo puede mandar «—» o «-» como «sin ticket»: cuenta como vacío.
const given = v => (v && !/^[\s\-–—]*$/.test(v) ? v.trim() : '');
const sentence = s => (/[.!?]$/.test(s.trim()) ? s.trim() : s.trim() + '.');

/** Entrada del registro en una línea de texto: para registros en lista y para la vista previa. */
export function changelogLine(entry, author, date = new Date().toISOString().slice(0, 10)) {
  // En una línea: un salto de línea dentro del texto rompería la lista del registro.
  entry = Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, v && String(v).replace(/\s*\r?\n\s*/g, ' ')]));
  author = author && String(author).replace(/\s*\r?\n\s*/g, ' ');
  const ticket = given(entry.ticket) ? `ticket ${given(entry.ticket)}` : 'sin ticket';
  const undo = entry.deshacer ? ` Cómo deshacerlo: ${sentence(entry.deshacer)}` : '';
  return `${date}, ${author || EMPTY}, ${ticket}: ${sentence(entry.cambio)}${undo}`;
}

/**
 * Quita un «Registro de cambios» escrito por el modelo en una página nueva: el registro lo pone siempre el servidor,
 * con fecha y autor reales. Devuelve las líneas sin esa sección y si había una.
 */
export function stripChangelog(lines) {
  const hs = headings(lines);
  const h = hs.find(x => fold(x.text) === fold(CHANGELOG));
  if (!h) return {lines, removed: false};
  const next = hs.find(x => x.i > h.i && x.level <= h.level);
  const out = [...lines.slice(0, h.i), ...(next ? lines.slice(next.i) : [])];
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return {lines: out, removed: true};
}

/** Fila del registro con las columnas de su tabla, sean las que sean y en el orden que estén. */
export function changelogRow(header, entry, author) {
  const values = {
    fecha: new Date().toISOString().slice(0, 10),
    autor: author || EMPTY,
    ticket: given(entry.ticket) || EMPTY,
    cambio: entry.cambio,
    'como deshacerlo': entry.deshacer || EMPTY,
    motivo: entry.motivo || EMPTY,
  };
  return header.map(c => values[fold(c)] ?? (fold(c).includes('deshacer') ? values['como deshacerlo'] : EMPTY));
}

export function addChangelog(lines, entry, author) {
  const hs = headings(lines);
  const h = hs.find(x => fold(x.text) === fold(CHANGELOG));
  if (!h) {
    const out = [...lines];
    while (out.length && !out[out.length - 1].trim()) out.pop();
    out.push(
      '',
      `## ${CHANGELOG}`,
      '',
      row(CHANGELOG_HEADER),
      row(CHANGELOG_HEADER.map(() => '---')),
      row(changelogRow(CHANGELOG_HEADER, entry, author)),
      '',
    );
    return out;
  }
  const t = tableIn(lines, section(lines, h.text, true));
  if (t)
    return applyOp(
      lines,
      {
        op: 'add_table_row',
        heading: h.text,
        row: changelogRow(t.header, entry, author),
      },
      true,
    ).lines;
  return applyOp(
    lines,
    {
      op: 'append_to_section',
      heading: h.text,
      markdown: `- ${changelogLine(entry, author)}`,
    },
    true,
  ).lines;
}

export const tagsText = tags =>
  tags
    ? Object.entries(tags)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n')
    : '';

// BookStack admite como máximo 180 caracteres en la nota de la revisión (el historial); el detalle completo va en el «Registro de cambios» de la página.
export const revisionNote = s => {
  const suffix = ' (vía asistente)';
  const a = Array.from(String(s));
  return (a.length > 180 - suffix.length ? a.slice(0, 180 - suffix.length - 1).join('') + '…' : a.join('')) + suffix;
};

export function mergeTags(existing, wanted) {
  const out = existing.map(t => ({name: t.name, value: t.value ?? ''}));
  for (const [name, value] of Object.entries(wanted)) {
    const i = out.findIndex(t => fold(t.name) === fold(name));
    if (i >= 0) out[i].value = String(value);
    else out.push({name, value: String(value)});
  }
  return out;
}
