import {AppError} from './errors.mjs';
import {CHANGELOG, cleanHeading} from './markdown-edit.mjs';
import {foldTitle as fold, htmlToLine, htmlToText} from './text.mjs';

const CHANGELOG_HEADER = ['Fecha', 'Autor', 'Ticket', 'Cambio', 'Cómo deshacerlo'];
const EMPTY = '-';
const given = v => (v && !/^[\s\-–—]*$/.test(v) ? String(v).trim() : '');

export const escHtml = s =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const safeUrl = u => (/^(?:https?:\/\/|adjunto:\d+$|\/uploads\/)/i.test(String(u).trim()) ? String(u).trim() : '');

/** Convierte Markdown en línea a HTML limpio y escapado (sin permitir etiquetas ni esquemas activos). */
export function inlineMdToHtml(text) {
  const src = String(text ?? '');
  // Separar tramos de código inline (`...`) para no formatear dentro de ellos.
  return src
    .split(/(`[^`\n]{1,500}`)/g)
    .map((part, i) => {
      if (i % 2 === 1) return `<code>${escHtml(part.slice(1, -1))}</code>`;
      // Imágenes ![alt](url) y enlaces [texto](url)
      let out = '';
      let pos = 0;
      const re = /(!)?\[([^[\]\n]{0,300})\]\(([^()\s\n]{1,1000})\)/g;
      for (const m of part.matchAll(re)) {
        out += formatInlinePlain(part.slice(pos, m.index));
        const url = safeUrl(m[3]);
        if (m[1] && url) out += `<img src="${escHtml(url)}" alt="${escHtml(m[2])}">`;
        else if (!m[1] && url) out += `<a href="${escHtml(url)}">${formatInlinePlain(m[2])}</a>`;
        else out += formatInlinePlain(m[0]);
        pos = m.index + m[0].length;
      }
      return out + formatInlinePlain(part.slice(pos));
    })
    .join('');
}

function formatInlinePlain(s) {
  return escHtml(s)
    .replace(/\*\*([^*\n]{1,300})\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]{1,200})\*(?=$|[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
}

const isTableRow = l => /^\s*\|/.test(l);
const isSepRow = l => /^\s*\|[\s:|-]+\|\s*$/.test(l);
const splitCols = l =>
  l
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(c => c.trim());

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
    // Bloque de código cercado (``` o ~~~)
    const fence = /^\s*(```|~~~)([^\n]{0,40})$/.exec(line);
    if (fence) {
      const mark = fence[1];
      const lang = fence[2].trim().replace(/[^a-z0-9_+-]/gi, '');
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(mark)) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(`<pre><code${lang ? ` class="language-${lang}"` : ''}>${escHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    // Encabezados (#..######)
    const h = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (h) {
      const lvl = h[1].length;
      out.push(`<h${lvl}>${inlineMdToHtml(h[2].trim())}</h${lvl}>`);
      i++;
      continue;
    }
    // Tabla Markdown
    if (isTableRow(line) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      const header = splitCols(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i]) && !isSepRow(lines[i])) {
        rows.push(splitCols(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${header.map(c => `<th>${inlineMdToHtml(c)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inlineMdToHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    // Lista no ordenada
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${inlineMdToHtml(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    // Lista ordenada
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(`<li>${inlineMdToHtml(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    // Cita
    if (/^\s*>\s?/.test(line)) {
      const qs = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qs.push(inlineMdToHtml(lines[i].replace(/^\s*>\s?/, '')));
        i++;
      }
      out.push(`<blockquote><p>${qs.join('<br>')}</p></blockquote>`);
      continue;
    }
    // Línea horizontal (---, ***, ___)
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    // Párrafo normal (junta líneas contiguas que no abren otro bloque)
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i]) &&
      !(isTableRow(lines[i]) && i + 1 < lines.length && isSepRow(lines[i + 1]))
    ) {
      para.push(inlineMdToHtml(lines[i].trim()));
      i++;
    }
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('\n');
}

/** Lista de encabezados HTML <h1>..<h6> con sus posiciones exactas en el string. */
export function htmlHeadings(html) {
  const out = [];
  const re = /<h([1-6])\b[^<>]{0,500}>([\s\S]{0,500}?)<\/h\1>/gi;
  for (const m of String(html ?? '').matchAll(re)) {
    out.push({
      level: Number(m[1]),
      text: htmlToLine(m[2]),
      start: m.index,
      openEnd: m.index + m[0].length,
      raw: m[0],
    });
  }
  return out;
}

/** Localiza una sección en HTML por su título (hasta el siguiente encabezado del mismo nivel o superior, o Registro de cambios). */
export function htmlSection(html, heading) {
  const wanted = fold(cleanHeading(heading));
  const hs = htmlHeadings(html);
  const idx = hs.findIndex(h => fold(h.text) === wanted);
  if (idx < 0)
    throw new AppError(
      'SECTION_NOT_FOUND',
      `No existe la sección «${cleanHeading(heading)}» en la página. Secciones disponibles: ${hs.map(h => h.text).join(', ') || '(ninguna)'}.`,
    );
  const h = hs[idx];
  const isLog = fold(h.text) === fold(CHANGELOG);
  const next = hs.find((x, i) => i > idx && (x.level <= h.level || (!isLog && fold(x.text) === fold(CHANGELOG))));
  return {
    title: h.text,
    level: h.level,
    start: h.start,
    openEnd: h.openEnd,
    end: next ? next.start : html.length,
  };
}

/** Aplica una operación sobre el HTML nativo de una página del editor visual sin convertirla a Markdown. */
export function applyHtmlOp(html, op, internal = false) {
  const src = String(html ?? '');
  const preview = s => htmlToText(s).trim().slice(0, 600);

  if (op.op === 'replace_text') {
    if (!op.find) throw new AppError('INVALID', 'replace_text requiere «find».');
    let matchStart = -1;
    let matchLen = 0;
    let count = src.split(op.find).length - 1;
    if (count === 1) {
      matchStart = src.indexOf(op.find);
      matchLen = op.find.length;
    } else if (!count) {
      const escaped = escHtml(op.find);
      count = src.split(escaped).length - 1;
      if (count === 1) {
        matchStart = src.indexOf(escaped);
        matchLen = escaped.length;
      } else if (!count && /[ \u00a0]/.test(op.find)) {
        // El editor visual (TinyMCE) inserta &nbsp; con frecuencia en lugar de espacios normales.
        const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pat = escHtml(op.find)
          .split(/[ \u00a0]+/)
          .map(escRe)
          .join('(?: |&nbsp;|\\u00a0)+');
        const matches = [...src.matchAll(new RegExp(pat, 'g'))];
        count = matches.length;
        if (count === 1) {
          matchStart = matches[0].index;
          matchLen = matches[0][0].length;
        }
      }
    }
    if (count > 1)
      throw new AppError(
        'AMBIGUOUS',
        `El texto «${op.find.slice(0, 120)}» aparece ${count} veces en la página. Copia un fragmento más largo y único.`,
      );
    if (!count)
      throw new AppError(
        'AMBIGUOUS',
        `No se encuentra «${op.find.slice(0, 120)}» en el HTML de la página. Lee la página con read_page(format="html") o usa append_to_section / add_section para añadir contenido sin tocar el HTML existente.`,
      );
    const hasHtmlTags = /<[a-z][^>]*>/i.test(op.find) || /<[a-z][^>]*>/i.test(String(op.replace ?? ''));
    if (
      hasHtmlTags &&
      /<(?:script|iframe|object|embed|style|form|base|meta)\b|\bon[a-z]+\s*=|javascript:/i.test(
        String(op.replace ?? ''),
      )
    ) {
      throw new AppError('INVALID', 'El reemplazo contiene HTML activo no permitido.');
    }
    const repl = hasHtmlTags ? String(op.replace ?? '') : inlineMdToHtml(String(op.replace ?? ''));
    const matched = src.slice(matchStart, matchStart + matchLen);
    const out = src.slice(0, matchStart) + repl + src.slice(matchStart + matchLen);
    return {html: out, antes: preview(matched), despues: preview(repl)};
  }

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
    if (hs.some(h => fold(h.text) === fold(title)))
      throw new AppError(
        'SECTION_EXISTS',
        `La sección «${title}» ya existe en la página; usa append_to_section, add_table_row o replace_section sobre ella.`,
      );
    const lvl = Math.min(4, Math.max(2, op.level ?? 2));
    const log = hs.find(h => fold(h.text) === fold(CHANGELOG));
    const at = log ? log.start : src.length;
    const block = `\n<h${lvl}>${escHtml(title)}</h${lvl}>\n${mdToHtml(op.markdown)}\n`;
    const out = src.slice(0, at) + block + src.slice(at);
    return {html: out, antes: '(sección nueva)', despues: preview(block)};
  }

  let sec;
  try {
    sec = htmlSection(src, op.heading);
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
    const block = `\n${mdToHtml(op.markdown)}\n`;
    const at = op.al_principio ? sec.openEnd : sec.end;
    const out = src.slice(0, at) + block + src.slice(at);
    return {html: out, antes: preview(src.slice(sec.start, sec.end)), despues: preview(block)};
  }

  if (op.op === 'add_table_row') {
    const body = src.slice(sec.openEnd, sec.end);
    const tableEndRel = body.lastIndexOf('</table>');
    if (tableEndRel < 0) throw new AppError('NO_TABLE', `La sección «${sec.title}» no contiene una tabla HTML.`);
    const tableStartRel = body.lastIndexOf('<table', tableEndRel);
    const tableHtml = body.slice(Math.max(0, tableStartRel), tableEndRel + 8);
    const firstRow = /<tr\b[^>]*>([\s\S]{0,4000}?)<\/tr>/i.exec(tableHtml);
    let cols = 0;
    if (firstRow) {
      for (const cell of firstRow[1].matchAll(/<(?:th|td)\b([^<>]{0,200})>/gi)) {
        const span = /\bcolspan\s*=\s*["']?(\d{1,3})/i.exec(cell[1]);
        cols += span ? Math.max(1, Number(span[1])) : 1;
      }
    }
    if (!Array.isArray(op.row) || (cols > 0 && op.row.length !== cols)) {
      throw new AppError(
        'INVALID',
        `La tabla de «${sec.title}» tiene ${cols} columnas; la fila debe tener las mismas.`,
      );
    }
    const newRow = `<tr>${op.row.map(c => `<td>${inlineMdToHtml(String(c))}</td>`).join('')}</tr>`;
    const tbodyEndRel = body.lastIndexOf('</tbody>', tableEndRel);
    const insertAt = sec.openEnd + (tbodyEndRel > tableStartRel ? tbodyEndRel : tableEndRel);
    const out = src.slice(0, insertAt) + newRow + src.slice(insertAt);
    return {html: out, antes: '(tabla HTML)', despues: op.row.join(' | ')};
  }

  if (op.op === 'remove_section') {
    const out = src.slice(0, sec.start) + src.slice(sec.end);
    const remainingText = htmlToText(out).replace(/\s+/g, ' ').trim();
    if (remainingText.length < 20)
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
    const block = `\n${mdToHtml(op.markdown)}\n`;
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
    const out = src.slice(0, start) + block + src.slice(end);
    return {html: out, antes: preview(src.slice(start, end)), despues: preview(block)};
  }

  throw new AppError('INVALID', `Operación desconocida: ${op.op}`);
}

/** Añade la fila del «Registro de cambios» en HTML nativo (sin convertir la página a Markdown). */
export function addHtmlChangelog(html, entry, author) {
  const src = String(html ?? '');
  const date = new Date().toISOString().slice(0, 10);
  const cells = [date, author || EMPTY, given(entry.ticket) || EMPTY, entry.cambio || EMPTY, entry.deshacer || EMPTY];
  const hs = htmlHeadings(src);
  const h = hs.find(x => fold(x.text) === fold(CHANGELOG));
  if (h) {
    const sec = htmlSection(src, h.text);
    const body = src.slice(sec.openEnd, sec.end);
    const tableEndRel = body.lastIndexOf('</table>');
    if (tableEndRel >= 0) {
      const rowHtml = `<tr>${cells.map(c => `<td>${escHtml(c)}</td>`).join('')}</tr>`;
      const tbodyEndRel = body.lastIndexOf('</tbody>', tableEndRel);
      const tableStartRel = body.lastIndexOf('<table', tableEndRel);
      const insertAt = sec.openEnd + (tbodyEndRel > tableStartRel ? tbodyEndRel : tableEndRel);
      return src.slice(0, insertAt) + rowHtml + src.slice(insertAt);
    }
    const item = `<p>${escHtml(`${date}, ${author || EMPTY}, ${given(entry.ticket) ? 'ticket ' + given(entry.ticket) : 'sin ticket'}: ${entry.cambio || ''}`)}</p>`;
    return src.slice(0, sec.end) + `\n${item}\n` + src.slice(sec.end);
  }
  const thead = `<thead><tr>${CHANGELOG_HEADER.map(c => `<th>${escHtml(c)}</th>`).join('')}</tr></thead>`;
  const tbody = `<tbody><tr>${cells.map(c => `<td>${escHtml(c)}</td>`).join('')}</tr></tbody>`;
  return `${src.trimEnd()}\n<h2>${CHANGELOG}</h2>\n<table>${thead}${tbody}</table>\n`;
}
