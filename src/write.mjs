// Escritura asistida con confirmación humana: proponer → (persona confirma) → aplicar.
// Soporta páginas (editar secciones, tablas, mover a capítulo, crear nuevas) y capítulos (crear/renombrar).
// Nunca borra, nunca escribe fuera de los libros permitidos y nunca aplica una propuesta caducada,
// duplicada en paralelo o sobre una página que ha cambiado desde que se propuso.

import {randomUUID, createHash} from 'node:crypto';
import {AppError} from './errors.mjs';
import {codeBlocks, cut, foldTitle as fold} from './text.mjs';
import {createProposalStore, lockKeysOf, sameConversation, targetOf} from './proposal-store.mjs';
import {
  CHANGELOG,
  addChangelog,
  analyzeChange,
  applyOp,
  changelogLine,
  cleanBook,
  cleanChapter,
  cleanHeading,
  describeChange,
  mergeTags,
  normalizeLineBreaks,
  previewText,
  revisionNote,
  stripChangelog,
  tagsText,
} from './markdown-edit.mjs';
import {findSecret} from './secrets.mjs';
import {WikiStructure} from './structure.mjs';

const MAX_PENDING = 100;
const MAX_CHANGES_PER_APPLY = 5; // un «sí» que confirma un cambio repartido en varias páginas
// Errores tras los que no se sabe si BookStack llegó a guardar: no se puede repetir a ciegas.
const UNCERTAIN_ERRORS = new Set(['TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_ERROR', 'BAD_RESPONSE']);

/**
 * Nombres que se solapan con uno nuevo: uno contiene al otro, o comparten la mayoría de palabras con significado.
 * Sirve para avisar («ya hay un capítulo VLANs»), nunca para bloquear.
 */
const STOP = new Set([
  'de',
  'del',
  'la',
  'las',
  'el',
  'los',
  'y',
  'en',
  'para',
  'con',
  'por',
  'una',
  'uno',
  'un',
  'the',
  'and',
  'of',
  'for',
]);
const wordsOf = s =>
  fold(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length > 1 && !STOP.has(w));
/** Lo que añade una operación, tal como la pidió el modelo. */
const addedText = op => op.markdown ?? op.replace ?? (op.row ? op.row.join(' | ') : undefined);

/** Los cambios de una modificación en palabras, para el formulario de confirmación. */
function describeOps(preview) {
  const short = v =>
    `«${cut(
      String(v ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
      110,
    )}»`;
  const added = v => short(v.nuevo ?? v.despues);
  const where = v => (v.seccion ? ` en la sección «${v.seccion}»` : '');
  const text = {
    replace_text: v => `Cambia ${short(v.antes)} por ${added(v)}`,
    append_to_section: v => `Añade${where(v)}: ${added(v)}`,
    add_section: v => `Añade la sección: ${added(v)}`,
    replace_section: v => `Reescribe${where(v) || ' una sección'}: ${added(v)}`,
    add_table_row: v => `Añade una fila${where(v)}: ${added(v)}`,
    append: v => `Añade al final: ${added(v)}`,
    renombrar_pagina: v => `Cambia el título a ${short(v.despues)}`,
    mover_a_capitulo: v => `La mueve al capítulo ${short(v.despues)}`,
    crear_y_mover_a_capitulo: v => `La mueve al capítulo nuevo ${short(v.despues)}`,
    etiquetas: v => `Etiquetas: ${short(v.despues)}`,
  };
  return preview
    .filter(v => text[v.operacion])
    .slice(0, 6)
    .map(v => text[v.operacion](v));
}

export function similarNames(name, items, max = 3) {
  const w = fold(name);
  const mine = new Set(wordsOf(name));
  return items
    .filter(x => {
      const o = fold(x.name);
      if (!o || o === w) return false;
      if ((o.length >= 4 && w.includes(o)) || (w.length >= 4 && o.includes(w))) return true;
      const theirs = wordsOf(x.name);
      const shared = theirs.filter(t => mine.has(t)).length;
      return shared > 0 && shared >= Math.ceil(Math.min(mine.size, theirs.length) * 0.6);
    })
    .slice(0, max)
    .map(x => ({id: x.id, name: x.name}));
}

// ---------------------------------------------------------------- Servicio
export class WriteService {
  constructor(api, config, audit = () => {}, {store = createProposalStore(), index = null, structure} = {}) {
    Object.assign(this, {api, config, audit, index}, store);
    this.structure = structure ?? new WikiStructure(api, config, index);
  }

  checkEnabled() {
    if (!this.config.write_enabled)
      throw new AppError('WRITE_DISABLED', 'La escritura está desactivada en este servidor MCP.');
  }

  /** Si falla una corrección, se anula la propuesta anterior sobre ese mismo elemento (o todas, si no se sabe cuál era). */
  discardPending(requester) {
    for (const [k, v] of this.pending) {
      if (sameConversation(v, requester) && (!requester.target || targetOf(v) === requester.target)) {
        this.pending.delete(k);
        this.superseded.set(k, null);
      }
    }
  }

  /** Autor para el «Registro de cambios»: «Nombre (email)» si Open WebUI envía las dos cabeceras. */
  authorOf(owner, origin) {
    if (owner && origin?.nombre) return `${origin.nombre} (${owner})`;
    return owner || this.config.write_author;
  }

  async withRollbackOnError(requester, fn) {
    try {
      return await fn();
    } catch (e) {
      if (e?.code !== 'WRITE_DISABLED') this.discardPending(requester);
      throw e;
    }
  }

  /** Libros donde se puede escribir, con su nombre. Con solo BOOKSTACK_WRITE_BOOKS no hace falta leer la estructura. */
  async allowedBooks(signal) {
    if (this.config.write_all || this.config.write_shelves?.length) {
      const [{books}, sc] = await Promise.all([this.structure.load(signal), this.structure.scope(signal)]);
      return books.filter(b => sc.all || sc.books.has(b.id)).map(b => ({id: b.id, nombre: b.name}));
    }
    if (!this.books) {
      this.books = await Promise.all(
        this.config.write_books.map(id =>
          this.api
            .get(`books/${id}`, {}, {signal})
            .then(b => ({id, nombre: b.name}))
            .catch(() => ({id, nombre: '(sin acceso)'})),
        ),
      );
    }
    return this.books;
  }

  /** fresh: al aplicar, los estantes de BOOKSTACK_WRITE_SHELVES se leen en el acto y no de la caché. */
  async allowed(bookId, signal, {fresh = false} = {}) {
    if (!(await this.structure.canWriteBook(bookId, signal, {fresh}))) {
      if (this.config.write_all)
        throw new AppError('WRITE_NOT_ALLOWED', `No se permite escribir en el libro ${bookId}.`);
      const list = (await this.allowedBooks(signal)).map(b => `${b.id} «${b.nombre}»`).join(', ');
      throw new AppError(
        'WRITE_NOT_ALLOWED',
        `No se permite escribir en el libro ${bookId}. Libros donde sí se puede escribir: ${list}. Si el cambio es para esos libros, usa su book_id. Si la página está en otro libro, no crees una copia: dile a la persona que ese libro no se edita desde el asistente y que pida el cambio a su responsable.`,
      );
    }
  }

  async resolveBook({book_id, book_name}, signal) {
    if (book_id) return book_id;
    const allowed = await this.allowedBooks(signal);
    if (!book_name) {
      if (allowed.length === 1) return allowed[0].id;
      throw new AppError(
        'INVALID',
        `Indica el libro. Libros donde se puede escribir: ${allowed.map(b => `${b.id} «${b.nombre}»`).join(', ')}.`,
      );
    }
    const w = fold(cleanBook(book_name));
    const exact = allowed.filter(b => fold(b.nombre) === w);
    const sub = exact.length ? exact : allowed.filter(b => fold(b.nombre).includes(w) || w.includes(fold(b.nombre)));
    const words = w.split(' ').filter(t => t.length >= 3);
    const hits = sub.length
      ? sub
      : words.length
        ? allowed.filter(b => words.every(t => fold(b.nombre).includes(t)))
        : [];
    if (hits.length !== 1) {
      throw new AppError(
        'INVALID',
        `No identifico el libro «${book_name}». Libros donde se puede escribir: ${allowed.map(b => `${b.id} «${b.nombre}»`).join(', ')}.`,
      );
    }
    return hits[0].id;
  }

  async resolveChapter({book_id, chapter_id, chapter_name, create_chapter = false}, signal) {
    if (chapter_id) {
      const ch = await this.api.get(`chapters/${chapter_id}`, {}, {signal});
      if (book_id && ch.book_id !== book_id) {
        throw new AppError(
          'INVALID',
          `El capítulo ${chapter_id} «${ch.name}» pertenece al libro ${ch.book_id}, no al libro ${book_id}.`,
        );
      }
      return {chapter_id: ch.id, book_id: ch.book_id, chapter_name: ch.name, create_new: false};
    }
    if (!chapter_name) return null;
    const rawName = cleanChapter(chapter_name);
    if (!rawName) throw new AppError('INVALID', 'El nombre del capítulo no puede estar vacío.');
    const allowed = book_id ? null : await this.allowedBooks(signal);
    const bookChapters = [];
    if (!book_id && this.config.write_all) {
      // Todos los libros: los capítulos salen de la estructura en caché, no de una llamada por libro.
      bookChapters.push(...(await this.structure.load(signal)).chapters);
    } else {
      for (const b of book_id ? [book_id] : allowed.map(x => x.id)) {
        const list = (await this.api.get('chapters', {'filter[book_id]': b, count: 500}, {signal}))?.data ?? [];
        for (const c of list) if (c.book_id === undefined || c.book_id === b) bookChapters.push(c);
      }
    }
    const w = fold(rawName);
    const exact = bookChapters.filter(c => fold(c.name) === w);
    // Si piden crear «Redes WiFi», un «Redes» que ya existe no vale: el parecido solo sirve para localizar.
    const hits =
      exact.length || create_chapter
        ? exact
        : bookChapters.filter(c => fold(c.name).includes(w) || w.includes(fold(c.name)));
    if (hits.length === 1) {
      return {
        chapter_id: hits[0].id,
        book_id: hits[0].book_id ?? book_id,
        chapter_name: hits[0].name,
        create_new: false,
      };
    }
    if (hits.length === 0 && create_chapter) {
      const targetBook = book_id ?? (allowed?.length === 1 ? allowed[0].id : null);
      if (!targetBook)
        throw new AppError('INVALID', 'Para crear un capítulo nuevo indica en qué libro va (book_id o book_name).');
      const similar = similarNames(
        rawName,
        bookChapters.filter(c => (c.book_id ?? targetBook) === targetBook),
      );
      return {chapter_id: null, book_id: targetBook, chapter_name: rawName, create_new: true, similar};
    }
    throw new AppError(
      'INVALID',
      `No identifico el capítulo «${rawName}». Capítulos donde se puede escribir: ${bookChapters.map(c => `${c.id} «${c.name}» (libro ${c.book_id})`).join(', ') || 'ninguno'}.${hits.length === 0 ? ' Si la persona pidió crear ese capítulo nuevo, repite con create_chapter=true; si no, omite chapter_name para crearla en el libro sin capítulo.' : ' Especifica el nombre completo o su chapter_id.'}`,
    );
  }

  /**
   * Guarda una propuesta y anula la anterior de la misma persona en la misma conversación.
   * Si es idéntica a la que ya está pendiente (hay modelos que repiten la llamada), devuelve la misma: así no se
   * multiplican los change_id y sigue valiendo el «sí» que la persona dé a lo que ya vio.
   */
  store(p) {
    const now = Date.now(),
      id = randomUUID(),
      fingerprint = createHash('sha256')
        .update(JSON.stringify({...p, mensaje: undefined}))
        .digest('hex');
    for (const [k, v] of this.pending)
      if (sameConversation(v, p) && v.fingerprint === fingerprint && v.expires >= now) {
        v.expires = now + this.config.proposal_ttl_ms;
        return k;
      }
    const target = targetOf(p);
    for (const [k, v] of this.pending) {
      const same = sameConversation(v, p) && targetOf(v) === target;
      if (same) this.superseded.set(k, id);
      if (same || v.expires < now) this.pending.delete(k);
    }
    if (this.pending.size >= MAX_PENDING)
      throw new AppError('BUSY', 'Demasiadas propuestas pendientes; inténtalo dentro de unos minutos.', true);
    while (this.superseded.size > 200) this.superseded.delete(this.superseded.keys().next().value);
    this.pending.set(id, {...p, fingerprint, expires: now + this.config.proposal_ttl_ms});
    return id;
  }

  /** Ninguna edición puede dejar un bloque de código abierto ni convertir en código (o al revés) el texto que va detrás. */
  checkCodeBlocks(before, after) {
    const a = codeBlocks(before),
      d = codeBlocks(after);
    if (a.unclosed) return; // la página ya estaba mal: se permite editarla y arreglarla
    let mal = d.unclosed;
    for (let i = before.length - 1, k = after.length - 1; !mal && i >= 0 && k >= 0 && before[i] === after[k]; i--, k--)
      mal = a.inCode[i] !== d.inCode[k];
    if (mal)
      throw new AppError(
        'INVALID',
        'El cambio deja un bloque de código sin cerrar o mal emparejado: cada bloque debe empezar y terminar con su línea ```. Corrígelo y repite la propuesta.',
      );
  }

  checkText(text) {
    if (!text) return;
    if (text.length > this.config.write_max_chars)
      throw new AppError('TOO_LARGE', `El cambio supera ${this.config.write_max_chars} caracteres.`);
    const s = findSecret(text);
    if (s)
      throw new AppError(
        'SECRET_DETECTED',
        `El texto parece contener ${s}. La documentación no debe guardar secretos: quítalo o referencia el gestor de contraseñas.`,
      );
  }

  /** Ticket del cambio: nunca inventado; si la organización fija un formato, es obligatorio y debe cumplirlo. */
  checkTicket(ticket) {
    const t = String(ticket ?? '').trim();
    const empty = !t || /^[-—–]+$/.test(t);
    const pattern = this.config.ticket_pattern;
    if (!pattern) return empty ? undefined : t.slice(0, 60);
    if (empty)
      throw new AppError(
        'TICKET_REQUIRED',
        'Esta wiki exige un ticket en cada cambio. Pide a la persona el número de ticket y vuelve a proponer el cambio con él; no lo inventes.',
      );
    if (t.length > 60 || !new RegExp(`^(?:${pattern})$`, 'u').test(t))
      throw new AppError(
        'INVALID_TICKET',
        `El ticket «${t.slice(0, 60)}» no tiene el formato de esta organización. Pide a la persona el ticket correcto.`,
      );
    return t;
  }

  async markdownOf(page, signal) {
    if (page.markdown) return {md: page.markdown, converted: false};
    const md = await this.api.get(`pages/${page.id}/export/markdown`, {}, {text: true, signal});
    return {md: String(md), converted: true};
  }

  proposeUpdate(
    {
      page_id,
      operations = [],
      changelog,
      ticket,
      tags,
      summary,
      name,
      chapter_id,
      chapter_name,
      create_chapter = false,
    },
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'update', page_id})}, async () => {
      this.checkEnabled();
      operations = operations.map(o => ({
        ...o,
        ...(o.markdown !== undefined ? {markdown: normalizeLineBreaks(o.markdown)} : {}),
        ...(o.replace !== undefined ? {replace: normalizeLineBreaks(o.replace)} : {}),
      }));
      const page = await this.api.get(`pages/${page_id}`, {}, {signal}).catch(e => {
        if (e?.code === 'NOT_FOUND')
          throw new AppError(
            'NOT_FOUND',
            `No existe la página ${page_id} (id inventado). Llama TÚ ahora a search con el nombre del equipo o sistema (no se lo pidas a la persona), toma el id de la página correcta y repite esta misma propuesta con ese id. No inventes IDs.`,
          );
        throw e;
      });
      if (!page || page.id !== page_id || page.draft) {
        throw new AppError(
          'NOT_FOUND',
          `No existe la página ${page_id}. Usa el id numérico que devuelve search (búscala primero); no inventes IDs.`,
        );
      }
      await this.allowed(page.book_id, signal);
      const chapterTarget =
        chapter_id !== undefined || chapter_name !== undefined
          ? await this.resolveChapter({book_id: page.book_id, chapter_id, chapter_name, create_chapter}, signal)
          : null;
      const newName = name && name.trim() !== page.name ? name.trim() : undefined;
      if (!operations.length && !tags && !chapterTarget && !newName) {
        throw new AppError(
          'INVALID',
          `Falta el cambio${changelog || ticket || summary ? ': changelog y summary solo lo describen' : ''}. Pon en operations lo que hay que modificar en la página, p. ej. {"op":"replace_text","find":"texto actual exacto","replace":"texto nuevo"} o {"op":"add_table_row","heading":"sección","row":["…"]}. Para cambiar solo el título de la página usa name con el título nuevo; para moverla, chapter_name.`,
        );
      }
      if (newName) this.checkText(newName);
      if (summary) this.checkText(summary);
      if (tags) this.checkText(tagsText(tags));
      const {md, converted} = await this.markdownOf(page, signal);
      let lines = md.replace(/\r\n/g, '\n').split('\n');
      const preview = [];
      for (const op of operations) {
        this.checkText(
          String(op.markdown ?? '') + '\n' + String(op.replace ?? '') + '\n| ' + (op.row ?? []).join(' | ') + ' |',
        );
        const r = applyOp(lines, op);
        this.checkCodeBlocks(lines, r.lines);
        // Con su contexto: la cabecera de la tabla, o la línea completa donde cae el texto sustituido.
        if (r.filas) this.checkText(r.filas.join('\n'));
        if (op.op === 'replace_text' && op.replace) this.checkText(r.despues);
        lines = r.lines;
        preview.push({
          operacion: op.op,
          seccion: op.heading ?? null,
          antes: r.antes,
          despues: r.despues,
          nuevo: addedText(op),
        });
      }
      if (newName) preview.push({operacion: 'renombrar_pagina', seccion: null, antes: page.name, despues: newName});
      if (chapterTarget) {
        preview.push({
          operacion: chapterTarget.create_new ? 'crear_y_mover_a_capitulo' : 'mover_a_capitulo',
          seccion: null,
          antes: page.chapter_id ? `capítulo ${page.chapter_id}` : 'sin capítulo',
          despues: chapterTarget.chapter_name,
        });
      }
      const tk = this.checkTicket(changelog?.ticket ?? ticket);
      // Todo cambio queda en el «Registro de cambios»: si no llega descripción, se redacta con lo que de verdad cambia.
      if (operations.length || chapterTarget || newName || changelog || ticket) {
        changelog = {
          ...changelog,
          cambio: changelog?.cambio || describeChange(operations, newName, chapterTarget) || 'Etiquetas actualizadas',
          ticket: tk,
        };
      }
      if (changelog && !changelog.deshacer)
        changelog = {
          ...changelog,
          deshacer: `Restaurar la revisión ${page.revision_count} desde el historial de la página`,
        };
      if (changelog) {
        this.checkText(Object.values(changelog).join(' '));
        lines = addChangelog(lines, changelog, this.authorOf(owner, origin));
        preview.push({
          operacion: 'registro_de_cambios',
          seccion: CHANGELOG,
          despues: changelogLine(changelog, this.authorOf(owner, origin)),
        });
      }
      const newTags = tags ? mergeTags(page.tags ?? [], tags) : undefined;
      if (tags) preview.push({operacion: 'etiquetas', despues: newTags.map(t => `${t.name}: ${t.value}`).join(', ')});
      const markdown = lines.join('\n');
      if (markdown === md && !tags && !chapterTarget && !newName)
        throw new AppError('NO_CHANGE', 'El cambio propuesto no modifica la página.');
      const analysis = analyzeChange(
        md.replace(/\r\n/g, '\n'),
        markdown,
        operations.filter(o => o.op === 'replace_text').map(o => o.find),
      );
      if (analysis.filas_borradas.length && !operations.some(o => o.quitar_filas === true)) {
        throw new AppError(
          'ROWS_REMOVED',
          `La propuesta borraría ${analysis.filas_borradas.length} fila(s) que ya existen: ${analysis.filas_borradas.map(l => '«' + l.slice(0, 80) + '»').join(', ')}. No reescribas la tabla entera: para añadir usa add_table_row; para corregir una fila usa replace_text solo sobre esa fila. Solo si la persona pidió expresamente quitar esas filas, repite con quitar_filas=true en la operación.`,
        );
      }
      if (analysis.destructivo) {
        throw new AppError(
          'DESTRUCTIVE',
          `El cambio eliminaría ${analysis.secciones_eliminadas.length ? 'las secciones ' + analysis.secciones_eliminadas.map(x => '«' + x + '»').join(', ') : analysis.lineas_quitadas + ' de ' + analysis.de_un_total_de + ' líneas'} de la página. El asistente no borra páginas ni vacía secciones. Si la persona pide borrar o dice que el equipo ya no existe, explícale que eso lo hace el responsable del libro en BookStack (queda en la papelera y el historial) y ofrece solo añadir una nota «Retirado» con replace_text sobre la primera línea, sin quitar contenido. Si quería cambiar algo concreto, usa replace_text o add_table_row sobre ese fragmento.`,
        );
      }
      const id = this.store({
        owner,
        ...origin,
        kind: 'update',
        page_id,
        ticket: tk,
        book_id: page.book_id,
        revision: page.revision_count,
        origMarkdown: md,
        markdown,
        tags: newTags,
        ...(newName ? {name: newName} : {}),
        ...(chapterTarget && !chapterTarget.create_new ? {chapter_id: chapterTarget.chapter_id} : {}),
        ...(chapterTarget?.create_new ? {create_chapter_name: chapterTarget.chapter_name} : {}),
        summary: cut(summary || preview.map(v => v.operacion).join(', '), 170),
        detalle: describeOps(preview),
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: todavía no se ha guardado nada.',
        change_id: id,
        pagina: {
          id: page.id,
          nombre: page.name,
          url: `${this.config.public_url}/link/${page.id}`,
          revision_actual: page.revision_count,
        },
        resumen: analysis.avisos.length
          ? analysis.avisos
          : ['Solo añade contenido; no quita ni cambia nada existente.'],
        cambios: preview.map(({nuevo, ...v}) => v),
        ...(converted
          ? {aviso: 'La página está escrita en el editor visual; al aplicar se guardará en Markdown.'}
          : {}),
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Enseña a la persona el «resumen» tal cual (con sus avisos) y los cambios, y pregunta si los aplicas. Si un aviso contradice lo que pidió, corrige la propuesta antes de preguntar. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  proposeChapter(
    {book_id, book_name, chapter_id, name, description, tags, summary, ticket},
    signal,
    owner = null,
    origin = {},
  ) {
    const target = targetOf(
      chapter_id ? {kind: 'update_chapter', chapter_id} : {kind: 'create_chapter', name: cleanChapter(name)},
    );
    return this.withRollbackOnError({owner, ...origin, target}, async () => {
      this.checkEnabled();
      const tk = this.checkTicket(ticket);
      const cleanName = cleanChapter(name);
      if (!cleanName || cleanName.length < 2)
        throw new AppError('INVALID', 'Indica un nombre válido para el capítulo.');
      this.checkText([cleanName, description ?? '', summary ?? '', tagsText(tags)].join('\n'));
      if (chapter_id) {
        const ch = await this.api.get(`chapters/${chapter_id}`, {}, {signal});
        if (book_id && ch.book_id !== book_id)
          throw new AppError('INVALID', `El capítulo ${chapter_id} pertenece al libro ${ch.book_id}.`);
        await this.allowed(ch.book_id, signal);
        const newTags = tags ? mergeTags(ch.tags ?? [], tags) : undefined;
        const id = this.store({
          owner,
          ...origin,
          kind: 'update_chapter',
          ticket: tk,
          chapter_id: ch.id,
          book_id: ch.book_id,
          updated_at: ch.updated_at,
          name: cleanName,
          description: description ?? ch.description ?? '',
          tags: newTags,
          summary: cut(summary || 'Actualización de capítulo', 170),
        });
        return {
          aplicado: false,
          estado: 'Propuesta pendiente de confirmación: el capítulo todavía no se ha modificado.',
          change_id: id,
          capitulo: {
            id: ch.id,
            nombre_actual: ch.name,
            nuevo_nombre: cleanName,
            libro: ch.book_id,
            descripcion: description ?? ch.description ?? '',
          },
          caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
          modo_prueba: this.config.write_dry_run,
          siguiente_paso:
            'Muestra los cambios del capítulo a la persona y pregunta si los aplicas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
        };
      }
      const book = await this.resolveBook({book_id, book_name}, signal);
      await this.allowed(book, signal);
      const siblings =
        (await this.api.get('chapters', {'filter[book_id]': book, count: 500}, {signal}))?.data?.filter(
          c => c.book_id === undefined || c.book_id === book,
        ) ?? [];
      const dup = siblings.find(c => fold(c.name) === fold(cleanName));
      const similar = similarNames(cleanName, siblings);
      if (dup) {
        throw new AppError(
          'DUPLICATE',
          `Ya existe el capítulo «${dup.name}» (id ${dup.id}) en ese libro. Si quieres añadir una página dentro de ese capítulo, usa kind="page" con chapter_name="${dup.name}".`,
        );
      }
      const id = this.store({
        owner,
        ...origin,
        kind: 'create_chapter',
        ticket: tk,
        book_id: book,
        name: cleanName,
        description: description ?? '',
        tags: tags ? mergeTags([], tags) : [],
        summary: cut(summary || 'Capítulo creado vía asistente', 170),
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: el capítulo todavía no existe.',
        change_id: id,
        nuevo_capitulo: {nombre: cleanName, libro: book, ...(description ? {descripcion: description} : {})},
        ...(similar.length
          ? {
              aviso: `El libro ya tiene capítulos de nombre parecido: ${similar.map(c => `${c.id} «${c.name}»`).join(', ')}. Pregunta a la persona si no debería ir en uno de ellos antes de crear otro.`,
            }
          : {}),
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Muestra el capítulo propuesto a la persona y pregunta si lo creas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  /**
   * Estante donde irá un libro nuevo. Si no existe y create_shelf=true, se creará con la misma propuesta
   * (solo con BOOKSTACK_WRITE_ALL). Devuelve {shelf_id} o {create_shelf_name}, o null si el libro va sin estante.
   */
  async resolveShelf({shelf_id, shelf_name, create_shelf = false}, signal) {
    const sc = await this.structure.scope(signal);
    if (!shelf_id && !shelf_name) {
      if (sc.all) return null;
      const list = [...sc.shelves];
      if (list.length === 1) return {shelf_id: list[0]};
      throw new AppError(
        'INVALID',
        list.length
          ? `Indica en qué estante va el libro nuevo (shelf_id o shelf_name). Estantes donde se pueden crear libros: ${list.join(', ')}. wiki_map los muestra con su nombre.`
          : 'Este servidor no permite crear libros: no hay estantes configurados en BOOKSTACK_WRITE_SHELVES. Dile a la persona que lo pida al administrador o que lo cree en BookStack.',
      );
    }
    const found = await this.structure.findShelf({shelf_id, shelf_name}, signal);
    if (found) {
      if (!(await this.structure.canWriteShelf(found.id, signal)))
        throw new AppError(
          'WRITE_NOT_ALLOWED',
          `No se pueden crear libros en el estante ${found.id} «${found.name}». wiki_map indica en qué estantes sí (se_pueden_crear_libros).`,
        );
      return {shelf_id: found.id, shelf_name: found.name};
    }
    if (shelf_id) throw new AppError('NOT_FOUND', `No existe el estante ${shelf_id} o no es visible.`);
    if (!create_shelf)
      throw new AppError(
        'INVALID',
        `No hay ningún estante «${shelf_name}». Si la persona quiere crearlo, repite con create_shelf=true; si no, elige uno de los que muestra wiki_map.`,
      );
    if (!sc.all)
      throw new AppError(
        'WRITE_NOT_ALLOWED',
        'Este servidor no permite crear estantes (solo con BOOKSTACK_WRITE_ALL). Propón el libro en un estante que ya exista.',
      );
    const name = cleanHeading(shelf_name);
    if (name.length < 2) throw new AppError('INVALID', 'Indica un nombre válido para el estante.');
    return {create_shelf_name: name};
  }

  /**
   * Un libro nuevo no puede llamarse igual que otro del mismo estante (o de los libros sin estante, si va sin él).
   * Los de igual nombre en otros estantes y los de nombre parecido se devuelven para avisar, no se bloquean.
   */
  async checkNewBookName(name, shelf, signal) {
    const {books, shelves} = await this.structure.load(signal);
    const shelved = new Set(shelves.flatMap(x => x.books));
    const siblings = shelf?.shelf_id
      ? new Set(shelves.find(x => x.id === shelf.shelf_id)?.books ?? [])
      : shelf?.create_shelf_name
        ? new Set()
        : new Set(books.filter(b => !shelved.has(b.id)).map(b => b.id));
    const same = books.filter(b => fold(b.name) === fold(name));
    const dup = same.find(b => siblings.has(b.id));
    if (dup)
      throw new AppError(
        'DUPLICATE',
        `Ya existe el libro «${dup.name}» (id ${dup.id}) en ese estante. Usa ese libro (book_id=${dup.id}) en vez de crear otro.`,
      );
    return [...same.map(b => ({id: b.id, name: b.name})), ...similarNames(name, books)].slice(0, 3);
  }

  /** Libro nuevo, y su estante si también es nuevo. */
  proposeBook(
    {name, description, tags, shelf_id, shelf_name, create_shelf, summary, ticket},
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'create_book', name})}, async () => {
      this.checkEnabled();
      const tk = this.checkTicket(ticket);
      const cleanName = cleanBook(name);
      if (!cleanName || cleanName.length < 2) throw new AppError('INVALID', 'Indica un nombre válido para el libro.');
      this.checkText([cleanName, description ?? '', summary ?? '', tagsText(tags), shelf_name ?? ''].join('\n'));
      const shelf = await this.resolveShelf({shelf_id, shelf_name, create_shelf}, signal);
      const similar = await this.checkNewBookName(cleanName, shelf, signal);
      const id = this.store({
        owner,
        ...origin,
        kind: 'create_book',
        ticket: tk,
        name: cleanName,
        description: description ?? '',
        tags: tags ? mergeTags([], tags) : [],
        ...(shelf ?? {}),
        summary: cut(summary || 'Libro creado vía asistente', 170),
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: el libro todavía no existe.',
        change_id: id,
        nuevo_libro: {
          nombre: cleanName,
          ...(description ? {descripcion: description} : {}),
          estante: shelf?.create_shelf_name
            ? {nombre: shelf.create_shelf_name, nuevo: true}
            : shelf
              ? {id: shelf.shelf_id, ...(shelf.shelf_name ? {nombre: shelf.shelf_name} : {})}
              : 'sin estante',
        },
        ...(similar.length
          ? {
              aviso: `Ya hay libros con nombre igual o parecido en otros sitios: ${similar.map(b => `${b.id} «${b.name}»`).join(', ')}. Pregunta a la persona si el contenido no debería ir en uno de ellos antes de crear otro libro.`,
            }
          : {}),
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Enseña a la persona dónde quedaría el libro (estante) y pregunta si lo creas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  /** Estante nuevo (solo con BOOKSTACK_WRITE_ALL). */
  proposeShelf({name, description, tags, summary, ticket}, signal, owner = null, origin = {}) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'create_shelf', name})}, async () => {
      this.checkEnabled();
      if (!this.config.write_all)
        throw new AppError(
          'WRITE_NOT_ALLOWED',
          'Este servidor no permite crear estantes (solo con BOOKSTACK_WRITE_ALL). Dile a la persona que lo pida al administrador.',
        );
      const tk = this.checkTicket(ticket);
      const cleanName = cleanHeading(name);
      if (!cleanName || cleanName.length < 2) throw new AppError('INVALID', 'Indica un nombre válido para el estante.');
      this.checkText([cleanName, description ?? '', summary ?? '', tagsText(tags)].join('\n'));
      const {shelves} = await this.structure.load(signal);
      const dup = shelves.find(x => fold(x.name) === fold(cleanName));
      if (dup) throw new AppError('DUPLICATE', `Ya existe el estante «${dup.name}» (id ${dup.id}).`);
      const similar = similarNames(cleanName, shelves);
      const id = this.store({
        owner,
        ...origin,
        kind: 'create_shelf',
        ticket: tk,
        name: cleanName,
        description: description ?? '',
        tags: tags ? mergeTags([], tags) : [],
        summary: cut(summary || 'Estante creado vía asistente', 170),
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: el estante todavía no existe.',
        change_id: id,
        nuevo_estante: {nombre: cleanName, ...(description ? {descripcion: description} : {})},
        ...(similar.length
          ? {
              aviso: `Ya hay estantes de nombre parecido: ${similar.map(x => `${x.id} «${x.name}»`).join(', ')}. Pregunta a la persona si no debería ir en uno de ellos.`,
            }
          : {}),
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Enseña el estante propuesto a la persona y pregunta si lo creas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  proposeNewPage(
    {
      book_id,
      book_name,
      create_book = false,
      shelf_id,
      shelf_name,
      create_shelf = false,
      chapter_id,
      chapter_name,
      create_chapter = false,
      name,
      markdown,
      tags,
      summary,
      changelog,
    },
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'create', name})}, async () => {
      this.checkEnabled();
      markdown = normalizeLineBreaks(markdown);
      // Libro nuevo (y estante, si hace falta): todo se crea al aplicar, en una sola propuesta.
      let newBook = null;
      if (create_book) {
        const bookName = cleanBook(book_name ?? '');
        if (book_id || bookName.length < 2)
          throw new AppError(
            'INVALID',
            'Para crear el libro con la página indica su nombre en book_name (sin book_id).',
          );
        if (chapter_id)
          throw new AppError(
            'INVALID',
            'Un libro nuevo no tiene capítulos todavía: usa chapter_name con create_chapter=true.',
          );
        if (chapter_name && !create_chapter)
          throw new AppError(
            'INVALID',
            'Un libro nuevo no tiene capítulos todavía: añade create_chapter=true para crear el capítulo.',
          );
        const shelf = await this.resolveShelf({shelf_id, shelf_name, create_shelf}, signal);
        newBook = {
          similarBooks: await this.checkNewBookName(bookName, shelf, signal),
          create_book_name: bookName,
          ...(shelf ?? {}),
        };
      }
      let book = newBook
        ? undefined
        : book_id || book_name
          ? await this.resolveBook({book_id, book_name}, signal)
          : undefined;
      const chap = newBook
        ? chapter_name
          ? {chapter_id: null, book_id: undefined, chapter_name: cleanChapter(chapter_name), create_new: true}
          : null
        : chapter_id || chapter_name
          ? await this.resolveChapter({book_id: book, chapter_id, chapter_name, create_chapter}, signal)
          : null;
      if (chap && !newBook) {
        book = chap.book_id;
        chapter_id = chap.chapter_id;
      }
      if (!newBook) {
        if (!book) book = await this.resolveBook({}, signal);
        await this.allowed(book, signal);
      }
      this.checkCodeBlocks([], markdown.split('\n'));
      const tk = this.checkTicket(changelog?.ticket);
      this.checkText(
        [String(name), markdown, Object.values(changelog ?? {}).join(' '), summary ?? '', tagsText(tags)].join('\n'),
      );
      const own = stripChangelog(markdown.replace(/\r\n/g, '\n').split('\n'));
      markdown = addChangelog(
        own.lines,
        {
          cambio: changelog?.cambio || 'Alta de la página',
          ticket: tk,
          motivo: changelog?.motivo,
          deshacer: changelog?.deshacer || 'Borrar la página (queda en la papelera de BookStack)',
        },
        this.authorOf(owner, origin),
      ).join('\n');
      const matches = await this.findPagesByName(name, signal);
      const dupSameBook = newBook ? null : matches.find(p => p.book_id === book);
      if (dupSameBook)
        throw new AppError(
          'DUPLICATE',
          `Ya existe una página «${name}» en ese libro (id ${dupSameBook.id}); propón una actualización en su lugar.`,
        );
      const dupOther = matches[0];
      if (dupOther && !(await this.structure.canWriteBook(dupOther.book_id, signal))) {
        throw new AppError(
          'DUPLICATE',
          `Ya existe una página «${name}» (id ${dupOther.id}) en un libro que no se edita desde el asistente. No crees una copia: dile a la persona que pida el cambio al responsable de ese libro.`,
        );
      }
      const keys = (
        String(name).match(/[A-Za-z]{2,}[-_]?[A-Za-z0-9]*[-_][A-Za-z0-9-]+|\b[A-Z]{2,}[0-9-]+[A-Z0-9-]*\b/g) ?? []
      ).slice(0, 3);
      const similar = [];
      for (const k of keys) {
        const r = await this.api
          .get('search', {query: `"${k}" {type:page}`, count: 5}, {signal})
          .catch(() => ({data: []}));
        for (const x of r.data ?? []) if (!similar.some(y => y.id === x.id)) similar.push({id: x.id, nombre: x.name});
      }
      const id = this.store({
        owner,
        ...origin,
        kind: 'create',
        ticket: tk,
        book_id: book,
        ...(newBook
          ? {
              create_book_name: newBook.create_book_name,
              shelf_id: newBook.shelf_id,
              create_shelf_name: newBook.create_shelf_name,
            }
          : {}),
        chapter_id: chap?.create_new ? undefined : chapter_id,
        ...(chap?.create_new ? {create_chapter_name: chap.chapter_name} : {}),
        name,
        markdown,
        tags: tags ? mergeTags([], tags) : [],
        summary: cut(summary || 'Página creada vía asistente', 170),
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: la página todavía no existe.',
        change_id: id,
        ...(similar.length
          ? {
              aviso: `Ya hay páginas que mencionan ${keys.join(', ')}: ${similar.map(x => `${x.id} «${x.nombre}»`).join(', ')}. Si el cambio es sobre ese equipo, probablemente debe ser una actualización (propose_page_update) y no una página nueva. Díselo a la persona.`,
              paginas_parecidas: similar,
            }
          : {}),
        nueva_pagina: {
          nombre: name,
          libro: newBook ? {nombre: newBook.create_book_name, nuevo: true} : book,
          ...(newBook?.similarBooks.length
            ? {
                aviso_libro: `Ya hay libros de nombre parecido: ${newBook.similarBooks.map(b => `${b.id} «${b.name}»`).join(', ')}. Pregunta a la persona si la página no debería ir en uno de ellos.`,
              }
            : {}),
          ...(newBook?.create_shelf_name
            ? {estante: {nombre: newBook.create_shelf_name, nuevo: true}}
            : newBook?.shelf_id
              ? {estante: {id: newBook.shelf_id, ...(newBook.shelf_name ? {nombre: newBook.shelf_name} : {})}}
              : {}),
          ...(chap
            ? {capitulo: chap.chapter_name, ...(chap.create_new ? {nuevo_capitulo: true} : {})}
            : {sin_capitulo: true}),
        },
        ...(chap?.similar?.length
          ? {
              aviso_capitulo: `El libro ya tiene capítulos de nombre parecido: ${chap.similar.map(c => `${c.id} «${c.name}»`).join(', ')}. Si la página encaja en uno de ellos, usa ese capítulo (chapter_id) en vez de crear «${chap.chapter_name}». Pregúntaselo a la persona.`,
            }
          : {}),
        ...(own.removed
          ? {
              nota_registro:
                'El «Registro de cambios» que venía en el texto se ha sustituido por el del servidor, con la fecha y el autor reales.',
            }
          : {}),
        contenido: previewText(markdown, 25000),
        caracteres: Array.from(markdown).length,
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Muestra la página propuesta a la persona y pregunta si la creas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  /** Devuelve la propuesta si existe, es de esta persona y sigue vigente; si no, explica por qué no se aplica. */
  getLiveProposal(change_id, owner) {
    const p = this.pending.get(change_id);
    if (!p && this.superseded.get(change_id) === null) {
      throw new AppError(
        'DISCARDED',
        'Esa propuesta quedó anulada: después se intentó preparar otra (una corrección) y ese intento falló. Dile a la persona que la corrección no se ha podido preparar y que no se ha guardado nada; vuelve a proponer el cambio corregido y enséñalo antes de aplicar.',
      );
    }
    if (!p && this.superseded.has(change_id)) {
      throw new AppError(
        'SUPERSEDED',
        'Esa propuesta fue sustituida por otra más reciente de la misma persona. Enseña la última propuesta y aplícala solo si la persona la confirma.',
      );
    }
    if (!p) {
      throw new AppError(
        'UNKNOWN_CHANGE',
        `No existe ninguna propuesta pendiente con change_id «${String(change_id).slice(0, 60)}». Usa el change_id EXACTO que devolvió propose_page_update o propose_new_page; si no tienes ninguno válido, vuelve a proponer el cambio y enséñalo. No inventes change_id.`,
      );
    }
    if ((p.owner ?? null) !== (owner ?? null))
      throw new AppError('ACCESS_DENIED', 'Esta propuesta la preparó otra persona; no puedes aplicarla.');
    if (p.expires < Date.now()) {
      this.pending.delete(change_id);
      throw new AppError('EXPIRED', 'La propuesta ha caducado; vuelve a proponer el cambio.');
    }
    if (p.inFlight) throw new AppError('BUSY', 'Esta propuesta ya se está aplicando; espere a que termine.', true);
    return p;
  }

  /**
   * Texto del formulario de confirmación: qué se va a guardar, dicho por el servidor (no por el modelo).
   * Comprueba antes que las propuestas existen y son de esta persona.
   */
  async describeForConfirmation(change_id, owner, signal) {
    const ids = [
      ...new Set(
        String(change_id)
          .split(/[\s,;]+/)
          .filter(Boolean),
      ),
    ].slice(0, MAX_CHANGES_PER_APPLY);
    const proposals = ids.map(id => this.getLiveProposal(id, owner));
    // Nombres en vez de números: lo que la persona reconoce. Si la wiki no responde, se queda el número.
    const names = new Map();
    const nameOf = async (type, id) => {
      if (!id) return null;
      const key = `${type}/${id}`;
      if (!names.has(key))
        names.set(
          key,
          await this.api.get(key, {}, {signal}).then(
            r => `«${r.name}»`,
            () => `${{books: 'libro', chapters: 'capítulo', shelves: 'estante'}[type] ?? 'página'} ${id}`,
          ),
        );
      return names.get(key);
    };
    const lines = [];
    for (const p of proposals) {
      const book = p.create_book_name ? `«${p.create_book_name}» (libro nuevo)` : await nameOf('books', p.book_id);
      const chapter = p.create_chapter_name
        ? `«${p.create_chapter_name}» (capítulo nuevo)`
        : await nameOf('chapters', p.chapter_id);
      const shelf = p.create_shelf_name
        ? `estante «${p.create_shelf_name}» (nuevo)`
        : p.create_book_name && p.shelf_id
          ? `estante ${await nameOf('shelves', p.shelf_id)}`
          : null;
      const where = [shelf, book, chapter].filter(Boolean).join(' › ');
      const what = {
        update: async () => `Modificar la página ${await nameOf('pages', p.page_id)}`,
        create: async () => `Página nueva «${p.name}» en ${where}`,
        create_chapter: async () => `Capítulo nuevo «${p.name}» en el libro ${book}`,
        update_chapter: async () => `Modificar el capítulo ${await nameOf('chapters', p.chapter_id)}`,
        create_book: async () =>
          `Libro nuevo «${p.name}»${p.shelf_id ? ` en el estante ${await nameOf('shelves', p.shelf_id)}` : ''}`,
        create_shelf: async () => `Estante nuevo «${p.name}»`,
      }[p.kind];
      // Solo hechos del servidor: el resumen del modelo podría contradecirlos (p. ej. un capítulo «nuevo» que ya existía).
      const detail = p.detalle?.length
        ? `\n${p.detalle.map(d => `  – ${d}`).join('\n')}`
        : p.kind === 'update'
          ? `\n  ${p.summary}`
          : '';
      lines.push(`• ${await what()}${p.ticket ? ` [${p.ticket}]` : ''}${detail}`);
    }
    return `¿Guardar en BookStack?\n${lines.join('\n')}`;
  }

  /** Otras propuestas vivas de la misma conversación: para confirmar con un solo «sí» un cambio que toca varias páginas. */
  otherPending(requester, exceptId) {
    const now = Date.now();
    return [...this.pending]
      .filter(([k, v]) => k !== exceptId && v.expires >= now && sameConversation(v, requester))
      .map(([k, v]) => ({
        change_id: k,
        sobre: v.kind === 'update' ? `página ${v.page_id}` : `«${cut(v.name ?? '', 80)}»`,
      }));
  }

  /** La propuesta existe, es de esta persona y la persona ha contestado después de verla. */
  /** verified: la persona aceptó en un formulario del cliente (elicitation); no hace falta que conteste en otro mensaje. */
  confirmable(change_id, owner, messageId, verified = false) {
    const p = this.getLiveProposal(change_id, owner);
    // Si el cliente identifica cada mensaje (Open WebUI), se comprueba que la persona ha contestado después de la propuesta.
    if (!verified && p.mensaje && (!messageId || p.mensaje === messageId)) {
      throw new AppError(
        'NOT_CONFIRMED',
        'La persona todavía no ha contestado: la propuesta se ha preparado en este mismo mensaje. Enséñasela, pregunta si la aplicas y TERMINA tu respuesta. Llama a apply_change solo cuando conteste que sí.',
      );
    }
    return p;
  }

  /**
   * apply_change: uno o varios change_id separados por comas. Con varios, antes de escribir ninguno se comprueba
   * que todos siguen vivos y que ninguna página o capítulo ha cambiado; después se guardan en orden.
   */
  async applyChanges({change_id, confirmed}, signal, owner = null, requester = {}) {
    const ids = [
      ...new Set(
        String(change_id)
          .split(/[\s,;]+/)
          .filter(Boolean),
      ),
    ];
    if (ids.length <= 1) return this.apply({change_id: ids[0] ?? '', confirmed}, signal, owner, requester);
    this.checkEnabled();
    if (ids.length > MAX_CHANGES_PER_APPLY)
      throw new AppError('INVALID', `Como mucho ${MAX_CHANGES_PER_APPLY} cambios a la vez.`);
    if (confirmed !== true)
      throw new AppError('NOT_CONFIRMED', 'Falta la confirmación explícita de la persona (confirmed=true).');
    const proposals = ids.map(id => this.confirmable(id, owner, requester.mensaje, requester.verificada));
    // Se reservan todas y se toman todos sus bloqueos a la vez: mientras dura el lote, nadie aplica ni toca esas propuestas.
    for (const p of proposals) p.inFlight = true;
    const keys = [...new Set(proposals.flatMap(lockKeysOf))];
    try {
      return await this.runExclusive(
        keys,
        async () => {
          for (const p of proposals) await this.checkFresh(p, signal);
          const done = [];
          for (const [i, id] of ids.entries()) {
            try {
              const result = await this.applyProposal(id, proposals[i], signal, owner, requester, true);
              done.push({change_id: id, ...result});
            } catch (e) {
              if (!done.length) throw e;
              throw new AppError(
                'PARTIAL',
                `Se han guardado ${done.length} de ${ids.length} cambios (${done.map(d => d.change_id).join(', ')}). El cambio ${id} no se ha guardado: ${e.message}`,
              );
            }
          }
          return {aplicado: true, cambios: done, mensaje: `Guardados los ${ids.length} cambios.`};
        },
        signal,
      );
    } finally {
      for (const p of proposals) p.inFlight = false;
    }
  }

  /** Falla con STALE si la página o el capítulo cambió desde la propuesta (sin escribir nada). */
  async checkFresh(p, signal) {
    if (p.kind === 'update') {
      const current = await this.api.get(`pages/${p.page_id}`, {}, {signal});
      if (current.revision_count !== p.revision)
        throw new AppError(
          'STALE',
          `La página ${p.page_id} ha cambiado desde la propuesta. No se ha guardado ninguno de los cambios: vuelve a proponer sobre la versión actual.`,
        );
    } else if (p.kind === 'update_chapter') {
      const current = await this.api.get(`chapters/${p.chapter_id}`, {}, {signal});
      if (current.updated_at !== p.updated_at)
        throw new AppError(
          'STALE',
          `El capítulo ${p.chapter_id} ha cambiado desde la propuesta. No se ha guardado ninguno de los cambios: vuelve a proponerlo.`,
        );
    }
  }

  async apply({change_id, confirmed}, signal, owner = null, requester = {}) {
    this.checkEnabled();
    if (confirmed !== true)
      throw new AppError('NOT_CONFIRMED', 'Falta la confirmación explícita de la persona (confirmed=true).');
    const p = this.confirmable(change_id, owner, requester.mensaje, requester.verificada);
    return this.applyProposal(change_id, p, signal, owner, requester, false);
  }

  /** Guarda una propuesta ya comprobada. locked: quien llama ya tiene sus bloqueos (lote de apply_change). */
  async applyProposal(change_id, p, signal, owner, {mensaje: messageId, verificada} = {}, locked = false) {
    const confirmation = verificada
      ? 'formulario del cliente'
      : p.mensaje && messageId
        ? 'en otro mensaje'
        : 'declarada por el modelo';
    const record = details =>
      this.audit({
        event: 'bookstack_write',
        change_id,
        ...(owner ? {usuario: owner} : {}),
        confirmacion: confirmation,
        ...(p.ticket ? {ticket: p.ticket} : {}),
        ...details,
      });
    p.inFlight = true;
    try {
      if (p.kind === 'create_shelf') {
        if (!this.config.write_all) throw new AppError('WRITE_NOT_ALLOWED', 'Ya no se permite crear estantes.');
      } else if (p.kind === 'create_book' || p.create_book_name) {
        if (p.shelf_id && !(await this.structure.canWriteShelf(p.shelf_id, signal)))
          throw new AppError('WRITE_NOT_ALLOWED', `Ya no se pueden crear libros en el estante ${p.shelf_id}.`);
      } else await this.allowed(p.book_id, signal, {fresh: true});
      if (this.config.write_dry_run) {
        this.pending.delete(change_id);
        return {aplicado: false, modo_prueba: true, mensaje: 'Modo prueba: el cambio no se ha escrito.'};
      }
      const save = () =>
        p.kind === 'create_shelf'
          ? this.saveShelf(p, record, signal)
          : p.kind === 'create_book'
            ? this.saveBook(p, record, signal)
            : p.kind.endsWith('chapter')
              ? this.saveChapter(p, record, signal)
              : this.savePage(p, record, signal);
      const result = locked ? await save() : await this.runExclusive(lockKeysOf(p), save, signal);
      this.pending.delete(change_id);
      return result;
    } catch (e) {
      // Colocar un libro ya creado se puede repetir sin riesgo (añadirlo dos veces al estante no duplica nada).
      if (e?.code === 'STALE' || (e?.code === 'UNCERTAIN' && !p.placing)) this.pending.delete(change_id);
      throw e;
    } finally {
      p.inFlight = false;
    }
  }

  /** Única salida hacia BookStack: si no se sabe si se guardó, lo dice y lo deja anotado. */
  async sendWrite(p, record, metodo, path, body, signal) {
    try {
      return await this.api.send(metodo, path, body, {signal});
    } catch (e) {
      const created = [
        p.createdShelfName && `el estante «${p.createdShelfName}»`,
        p.createdBookName && `el libro «${p.createdBookName}»`,
        p.createdChapterName && `el capítulo «${p.createdChapterName}»`,
      ].filter(Boolean);
      const placeNote = p.placing
        ? ` Falta colocar el libro en el estante ${p.shelf_id}: repite apply_change con el mismo change_id para intentarlo de nuevo, sin crear otro libro.`
        : '';
      const createdNote = (created.length ? ` Sí se ha creado ${created.join(', ')}.` : '') + placeNote;
      if (UNCERTAIN_ERRORS.has(e?.code)) {
        record({resultado: 'incierto', kind: p.kind, ruta: path, error: e.code});
        throw new AppError(
          'UNCERTAIN',
          `No se sabe si BookStack llegó a guardar el cambio (${e.code}).${createdNote} No lo repitas a ciegas: busca la página o el capítulo, dile a la persona lo que encuentres y, si falta, vuelve a proponerlo.`,
        );
      }
      if (createdNote) throw new AppError('PARTIAL', `${e.message}${createdNote} El resto no se ha guardado.`);
      throw e;
    }
  }

  /** Capítulo del libro con exactamente ese nombre, si existe. */
  async findChapterByName(book_id, name, signal) {
    const list = (await this.api.get('chapters', {'filter[book_id]': book_id, count: 500}, {signal}))?.data ?? [];
    return list.find(c => (c.book_id === undefined || c.book_id === book_id) && fold(c.name) === fold(name));
  }

  /** Páginas visibles con exactamente ese nombre, en cualquier libro. */
  async findPagesByName(name, signal) {
    const list = (await this.api.get('pages', {'filter[name]': name, count: 10}, {signal}))?.data ?? [];
    return list.filter(p => fold(p.name) === fold(name));
  }

  async createChapterForPage(p, record, book_id, signal) {
    const existing = await this.findChapterByName(book_id, p.create_chapter_name, signal); // alguien pudo crearlo tras la propuesta
    if (existing) return void Object.assign(p, {chapter_id: existing.id, create_chapter_name: undefined});
    const ch = await this.sendWrite(p, record, 'POST', 'chapters', {book_id, name: p.create_chapter_name}, signal);
    record({kind: 'create_chapter', chapter_id: ch.id, book_id});
    this.index?.upsertChapter(ch);
    this.structure.invalidate();
    // La propuesta apunta ya al capítulo creado: si la página falla y se repite, no se crea otro.
    Object.assign(p, {chapter_id: ch.id, createdChapterName: ch.name, create_chapter_name: undefined});
  }

  async saveChapter(p, record, signal) {
    const isNew = p.kind === 'create_chapter';
    if (isNew) {
      const existing = await this.findChapterByName(p.book_id, p.name, signal);
      if (existing)
        throw new AppError(
          'DUPLICATE',
          `Alguien ha creado ya el capítulo «${existing.name}» (id ${existing.id}) después de la propuesta. No se ha creado otro.`,
        );
    } else {
      const current = await this.api.get(`chapters/${p.chapter_id}`, {}, {signal});
      await this.allowed(current.book_id, signal, {fresh: true});
      if (current.updated_at !== p.updated_at)
        throw new AppError(
          'STALE',
          'El capítulo ha cambiado desde la propuesta. Vuelve a proponer el cambio sobre la versión actual.',
        );
    }
    const body = {
      ...(isNew ? {book_id: p.book_id} : {}),
      name: p.name,
      ...(p.description ? {description: p.description} : {}),
      ...(p.tags?.length ? {tags: p.tags} : {}),
    };
    const ch = await this.sendWrite(
      p,
      record,
      isNew ? 'POST' : 'PUT',
      isNew ? 'chapters' : `chapters/${p.chapter_id}`,
      body,
      signal,
    );
    const book = ch.book_id ?? p.book_id;
    this.index?.upsertChapter(ch);
    this.structure.invalidate();
    record({kind: p.kind, chapter_id: ch.id, book_id: book});
    return {
      aplicado: true,
      capitulo: {
        id: ch.id,
        nombre: ch.name,
        libro: book,
        url: `${this.config.public_url}/books/${encodeURIComponent(ch.book_slug ?? book)}/chapter/${encodeURIComponent(ch.slug ?? ch.id)}`,
      },
    };
  }

  /** Crea el estante si la propuesta lo trae como nuevo (o lo reutiliza si alguien lo creó después). */
  async ensureShelf(p, record, signal) {
    if (!p.create_shelf_name) return;
    const existing = (await this.structure.load(signal)).shelves.find(x => fold(x.name) === fold(p.create_shelf_name));
    if (existing) {
      Object.assign(p, {shelf_id: existing.id, create_shelf_name: undefined});
      return;
    }
    const sh = await this.sendWrite(p, record, 'POST', 'shelves', {name: p.create_shelf_name}, signal);
    record({kind: 'create_shelf', shelf_id: sh.id});
    this.structure.invalidate();
    Object.assign(p, {shelf_id: sh.id, createdShelfName: sh.name, create_shelf_name: undefined});
  }

  /**
   * Crea el libro nuevo y lo coloca en su estante, en dos pasos que se pueden repetir por separado: si colocar falla,
   * repetir la propuesta no crea otro libro, solo vuelve a intentar colocarlo.
   */
  async ensureBook(p, record, signal, extra = {}) {
    if (!p.createdBook) {
      this.structure.invalidate();
      await this.checkNewBookName(
        p.create_book_name ?? p.name,
        p.shelf_id ? {shelf_id: p.shelf_id} : p.create_shelf_name ? {create_shelf_name: p.create_shelf_name} : null,
        signal,
      ).catch(e => {
        if (e?.code === 'DUPLICATE')
          throw new AppError(
            'DUPLICATE',
            `${e.message.replace(/\. Usa ese libro.*/, '')}: alguien lo ha creado después de la propuesta. No se ha creado otro.`,
          );
        throw e;
      });
      await this.ensureShelf(p, record, signal);
      const book = await this.sendWrite(
        p,
        record,
        'POST',
        'books',
        {name: p.create_book_name ?? p.name, ...extra},
        signal,
      );
      record({kind: 'create_book', book_id: book.id, ...(p.shelf_id ? {shelf_id: p.shelf_id} : {})});
      Object.assign(p, {
        createdBook: {id: book.id, name: book.name, slug: book.slug},
        createdBookName: book.name,
        book_id: book.id,
      });
      this.structure.invalidate();
    }
    if (p.shelf_id && !p.placed) {
      // BookStack sustituye la lista entera de libros del estante: se lee justo antes y se añade el nuevo.
      // Requisito: el usuario del MCP debe ver todos los libros del estante (los que no vea se quitarían de él).
      p.placing = true;
      const shelf = await this.api.get(`shelves/${p.shelf_id}`, {}, {signal}).catch(e => {
        throw new AppError(
          'PARTIAL',
          `${e.message} Sí se ha creado el libro «${p.createdBook.name}», pero falta colocarlo en el estante ${p.shelf_id}: repite apply_change con el mismo change_id para intentarlo de nuevo, sin crear otro libro.`,
        );
      });
      const ids = [...new Set([...(shelf.books ?? []).map(b => b.id), p.createdBook.id])];
      await this.sendWrite(p, record, 'PUT', `shelves/${p.shelf_id}`, {books: ids}, signal);
      Object.assign(p, {placed: true, placing: false});
      this.structure.invalidate();
    }
    return p.createdBook;
  }

  async saveBook(p, record, signal) {
    const book = await this.ensureBook(p, record, signal, {
      ...(p.description ? {description: p.description} : {}),
      ...(p.tags?.length ? {tags: p.tags} : {}),
    });
    return {
      aplicado: true,
      libro: {
        id: book.id,
        nombre: book.name,
        ...(p.shelf_id ? {estante: p.shelf_id} : {}),
        url: `${this.config.public_url}/books/${encodeURIComponent(book.slug ?? book.id)}`,
      },
    };
  }

  async saveShelf(p, record, signal) {
    this.structure.invalidate();
    const dup = (await this.structure.load(signal)).shelves.find(x => fold(x.name) === fold(p.name));
    if (dup)
      throw new AppError(
        'DUPLICATE',
        `Alguien ha creado ya el estante «${dup.name}» (id ${dup.id}). No se ha creado otro.`,
      );
    const sh = await this.sendWrite(
      p,
      record,
      'POST',
      'shelves',
      {
        name: p.name,
        ...(p.description ? {description: p.description} : {}),
        ...(p.tags?.length ? {tags: p.tags} : {}),
      },
      signal,
    );
    record({kind: 'create_shelf', shelf_id: sh.id});
    this.structure.invalidate();
    return {
      aplicado: true,
      estante: {
        id: sh.id,
        nombre: sh.name,
        url: `${this.config.public_url}/shelves/${encodeURIComponent(sh.slug ?? sh.id)}`,
      },
    };
  }

  async savePage(p, record, signal) {
    const isNew = p.kind === 'create';
    if (isNew && p.create_book_name) await this.ensureBook(p, record, signal);
    let book_id = p.book_id;
    if (!isNew) {
      const current = await this.api.get(`pages/${p.page_id}`, {}, {signal});
      await this.allowed(current.book_id, signal, {fresh: true});
      if (current.revision_count !== p.revision) {
        throw new AppError(
          'STALE',
          'La página ha cambiado desde la propuesta (otra persona la editó). Vuelve a proponer el cambio sobre la versión actual.',
        );
      }
      book_id = current.book_id;
    } else {
      const existing = (await this.findPagesByName(p.name, signal)).find(x => x.book_id === book_id);
      if (existing)
        throw new AppError(
          'DUPLICATE',
          `Alguien ha creado ya la página «${existing.name}» (id ${existing.id}) después de la propuesta. No se ha creado otra.`,
        );
    }
    if (p.chapter_id && !p.createdChapterName)
      await this.allowed((await this.api.get(`chapters/${p.chapter_id}`, {}, {signal})).book_id, signal, {fresh: true}); // pudo moverse de libro
    if (p.create_chapter_name) await this.createChapterForPage(p, record, book_id, signal);
    const parent = p.chapter_id ? {chapter_id: p.chapter_id} : isNew ? {book_id} : {};
    const body = {
      changelog: revisionNote(p.ticket ? `${p.ticket}: ${p.summary}` : p.summary),
      ...parent,
      ...(p.name ? {name: p.name} : {}),
      ...(isNew || p.markdown !== p.origMarkdown ? {markdown: p.markdown} : {}),
      ...(p.tags ? {tags: p.tags} : {}),
    };
    const page = await this.sendWrite(
      p,
      record,
      isNew ? 'POST' : 'PUT',
      isNew ? 'pages' : `pages/${p.page_id}`,
      body,
      signal,
    );
    this.index?.upsertPage(page);
    // BookStack no ofrece «guardar solo si no ha cambiado»: si otra edición entró entre la comprobación y el guardado,
    // la revisión salta más de una. No se puede impedir, pero se detecta y se avisa.
    const overlap = !isNew && page.revision_count > p.revision + 1;
    record({
      kind: p.kind,
      page_id: page.id,
      book_id: page.book_id,
      revision: page.revision_count,
      ...(overlap ? {edicion_simultanea: true} : {}),
    });
    return {
      aplicado: true,
      ...(overlap
        ? {
            aviso: `Alguien editó la página justo mientras se guardaba (revisión ${p.revision} → ${page.revision_count}). Dile a la persona que revise el historial de la página por si su edición se ha perdido.`,
          }
        : {}),
      pagina: {
        id: page.id,
        nombre: page.name,
        ...(page.chapter_id ? {chapter_id: page.chapter_id} : {}),
        url: `${this.config.public_url}/link/${page.id}`,
        revision: page.revision_count,
      },
    };
  }
}
