// Escritura asistida con confirmación humana: proponer → (persona confirma) → aplicar.
// Soporta páginas (editar secciones, tablas, mover a capítulo, crear nuevas) y capítulos (crear/renombrar).
// Nunca borra, nunca escribe fuera de los libros permitidos y nunca aplica una propuesta caducada,
// duplicada en paralelo o sobre una página que ha cambiado desde que se propuso.

import {randomUUID, createHash} from 'node:crypto';
import {AppError} from './errors.mjs';
import {
  activeHtml,
  codeBlocks,
  cut,
  decodeHtml,
  listHeadings,
  htmlToText,
  shorten,
  foldTitle as fold,
} from './text.mjs';
import {countMisses, createProposalStore, lockKeysOf, sameConversation, targetOf} from './proposal-store.mjs';
import {applyHtmlOp, addHtmlChangelog, escHtml, htmlOutline} from './html-edit.mjs';
import {
  CHANGELOG,
  addChangelog,
  analyzeChange,
  takeChangelogRows,
  applyOp,
  changelogLine,
  cleanBook,
  cleanChapter,
  cleanHeading,
  describeChange,
  brokenSteps,
  lostSections,
  mapHtmlImages,
  mapImages,
  mergeTags,
  normalizeLineBreaks,
  previewText,
  revisionNote,
  stripChangelog,
  tagsText,
} from './markdown-edit.mjs';
import {originalPath} from './images.mjs';
import {findSecret} from './secrets.mjs';
import {WikiStructure} from './structure.mjs';

const MAX_PENDING = 200;
const MAX_PENDING_PER_PERSON = 20; // nadie agota las propuestas de los demás; al pasar, caduca la suya más antigua
const MAX_OPERATIONS = 40; // sumando las correcciones de una misma propuesta
const MAX_CHANGES_PER_APPLY = 5; // un «sí» que confirma un cambio repartido en varias páginas
// Errores tras los que no se sabe si BookStack llegó a guardar: no se puede repetir a ciegas.
const UNCERTAIN_ERRORS = new Set(['TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_ERROR', 'BAD_RESPONSE']);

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

const MAX_DESCRIBED = 12; // cambios que se listan en el formulario
/** ![texto](adjunto:2): la captura 2 que la persona ha adjuntado en este chat. */
const ATTACHMENT = /^adjunto:([1-9]\d{0,2})$/i;

/** Pone la dirección de cada captura subida; las que no se han podido subir quedan marcadas como pendientes. */
const placeUploads = p =>
  (p.isHtml ? mapHtmlImages : mapImages)(p.markdown, ({alt, src}) => {
    const n = Number(ATTACHMENT.exec(src)?.[1]);
    if (!p.uploads.some(x => x.n === n)) return undefined;
    const url = p.uploaded?.get(n);
    const text = alt.replace(/[*|<>[\]]/g, '').trim() || `Captura ${n}`;
    if (p.isHtml)
      return url
        ? `<img src="${escHtml(url)}" alt="${escHtml(text)}">`
        : `<em>(Captura pendiente: ${escHtml(text)})</em>`;
    return url ? `![${text}](${url})` : `*(Captura pendiente: ${text})*`;
  });

function uploadResult(p, unplaced) {
  if (!p.uploads?.length) return {};
  const failed = p.uploads.filter(x => unplaced || !p.uploaded?.has(x.n));
  return {
    capturas_subidas: p.uploads.length - failed.length,
    ...(failed.length
      ? {
          capturas_pendientes: failed.map(x => x.alt),
          aviso_capturas: `El texto se ha guardado, pero ${failed.length} captura(s) no se han podido subir${p.uploadError === 'ACCESS_DENIED' ? ' (al usuario de BookStack del MCP le falta el permiso de crear imágenes)' : ''}: en su sitio pone «Captura pendiente». Dile a la persona que las pegue ahí desde BookStack.`,
        }
      : {}),
  };
}

/** Lo que el asistente quiere que la persona sepa antes de aceptar. Va aparte y con su nombre: no es un hecho del servidor. */
const personNote = t => {
  const note = String(t ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return note ? [`Aviso del asistente: ${shorten(note, 1000)}`] : [];
};

// Errores que no tocan la propuesta anterior: se corrige partiendo de ella.
const KEEPS_PENDING = new Set(['WRITE_DISABLED', 'PREVIOUS_CHANGES_LOST', 'STEPS_REPEATED', 'USE_ATTACHMENT']);

const subsectionNotices = list =>
  list.map(
    ([title, sub]) =>
      `El texto queda al final de «${title}», dentro de su subapartado «${sub}». Si se refiere a toda la sección, repite con al_principio=true y quedará justo debajo del título.`,
  );

// Avisos del análisis que la persona tiene que ver también en el formulario.
const FORM_NOTICE = /^(Desaparecen|Quita \d+ captura|La numeración|Quedan pasos)/;

const tagList = tags => (tags ?? []).map(({name, value}) => ({name, value}));

/** Los cambios de una modificación en palabras, para el formulario de confirmación. */
function describeOps(preview) {
  const short = v =>
    `«${shorten(
      String(v ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
      220,
    )}»`;
  const added = v => short(v.nuevo ?? v.despues);
  const where = v => (v.seccion ? ` en la sección «${v.seccion}»` : '');
  const text = {
    replace_text: v => `Cambia:\n    Antes: ${short(v.antes)}\n    Después: ${added(v)}`,
    append_to_section: v => `Añade${where(v)}: ${added(v)}`,
    add_section: v => `Añade la sección: ${added(v)}`,
    replace_section: v => `Reescribe${where(v) || ' una sección'}: ${added(v)}`,
    remove_section: v => `Elimina la sección «${v.seccion}» (recuperable en el historial de BookStack)`,
    add_table_row: v => `Añade una fila${where(v)}: ${added(v)}`,
    append: v => `Añade al final: ${added(v)}`,
    renombrar_pagina: v => `Cambia el título a ${short(v.despues)}`,
    mover_a_capitulo: v => `La mueve al capítulo ${short(v.despues)}`,
    crear_y_mover_a_capitulo: v => `La mueve al capítulo nuevo ${short(v.despues)}`,
    etiquetas: v => `Etiquetas: ${short(v.despues)}`,
  };
  const all = preview.filter(v => text[v.operacion]).map(v => text[v.operacion](v));
  // La persona confirma con este texto: si no caben todos los cambios, tiene que saberlo.
  return all.length > MAX_DESCRIBED
    ? [
        ...all.slice(0, MAX_DESCRIBED),
        `… y ${all.length - MAX_DESCRIBED} cambio(s) más: están en la propuesta del chat`,
      ]
    : all;
}

/**
 * Nombres que se solapan con uno nuevo: uno contiene al otro, o comparten la mayoría de palabras con significado.
 * Sirve para avisar («ya hay un capítulo VLANs»), nunca para bloquear.
 */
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
  /** credential: huella del token personal con el que se trabaja; null si es el común. */
  constructor(
    api,
    config,
    audit = () => {},
    {store = createProposalStore(), index = null, structure, credential = null} = {},
  ) {
    Object.assign(this, {api, config, audit, index, credential}, store);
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
      if (!KEEPS_PENDING.has(e?.code)) this.discardPending(requester);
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
            // Con token personal no se nombran libros que esta persona no ve, ni siquiera por su número.
            .catch(e =>
              this.credential && ['NOT_FOUND', 'ACCESS_DENIED'].includes(e?.code) ? null : {id, nombre: '(sin acceso)'},
            ),
        ),
      ).then(list => list.filter(Boolean));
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
        `No se permite escribir en el libro ${bookId}. Libros donde sí se puede escribir: ${list || 'ninguno que vea esta persona'}. Si el cambio es para esos libros, usa su book_id. Si la página está en otro libro, no crees una copia: dile a la persona que ese libro no se edita desde el asistente y que pida el cambio a su responsable.`,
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
    const exact = bookChapters.filter(c => fold(cleanChapter(c.name)) === w);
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
  store(proposal) {
    const p = {...proposal, credential: this.credential};
    const now = Date.now(),
      id = randomUUID(),
      fingerprint = createHash('sha256')
        // Una captura cuenta por su huella: escribir sus megas en JSON pararía el servidor.
        .update(JSON.stringify({...p, mensaje: undefined, uploads: p.uploads?.map(({data, ...x}) => x)}))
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
    const own = [...this.pending].filter(([, v]) => p.owner && v.owner === p.owner && !v.inFlight);
    for (const [k] of own.slice(0, Math.max(0, own.length - MAX_PENDING_PER_PERSON + 1))) this.pending.delete(k);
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

  /** Nada que se ejecute en el navegador de quien lee. BookStack ya lo quita al mostrar la página; aquí no llega a guardarse. */
  checkActiveHtml(before, after, options) {
    const found = activeHtml(after, options);
    if (found.length > activeHtml(before, options).length)
      throw new AppError(
        'ACTIVE_CONTENT',
        `El texto lleva código que se ejecutaría en el navegador («${shorten(found.at(-1), 60)}») y BookStack no lo mostraría. Si es un ejemplo, ponlo entre \`comillas invertidas\` o en un bloque de código (con una línea en blanco delante si va detrás de HTML); si no, quítalo.`,
      );
  }

  /**
   * Lo que se pierde con el cambio, igual en Markdown que en el editor visual (ahí, sobre htmlOutline). Rechaza borrar filas o
   * apartados que nadie ha pedido quitar; si está permitido, devuelve el análisis con sus avisos.
   */
  checkLosses(before, edited, operations, repeatedRows = []) {
    const analysis = analyzeChange(
      before,
      edited,
      operations.filter(o => o.op === 'replace_text').map(o => o.find),
    );
    if (analysis.filas_borradas.length && !operations.some(o => o.quitar_filas === true)) {
      throw new AppError(
        'ROWS_REMOVED',
        `La propuesta borraría ${analysis.filas_borradas.length} fila(s) que ya existen: ${analysis.filas_borradas.map(l => '«' + l.slice(0, 80) + '»').join(', ')}. No reescribas la tabla entera: para añadir usa add_table_row; para corregir una fila usa replace_text solo sobre esa fila. Solo si la persona pidió expresamente quitar esas filas, repite con quitar_filas=true en la operación.`,
      );
    }
    // Sustituir un tramo entero por otro (hasta) o eliminar explícitamente una sección (remove_section) se permiten con aviso.
    const explicitRemove = operations.some(o => o.op === 'remove_section');
    const swapped =
      (operations.some(o => o.op === 'replace_section' && o.hasta) &&
        analysis.lineas_anadidas >= Math.max(3, 0.1 * analysis.lineas_quitadas)) ||
      explicitRemove;
    if (swapped && analysis.secciones_eliminadas.length)
      analysis.avisos.unshift(
        explicitRemove
          ? `Se elimina(n) explícitamente ${analysis.secciones_eliminadas.length} apartado(s): ${analysis.secciones_eliminadas.map(x => '«' + x + '»').join(', ')} (recuperable desde el historial de BookStack).`
          : `Desaparecen ${analysis.secciones_eliminadas.length} apartado(s), sustituidos por el texto nuevo: ${analysis.secciones_eliminadas.map(x => '«' + x + '»').join(', ')}. Lo que digan y el texto nuevo no traiga, se pierde de la página (queda en su historial).`,
      );
    if (analysis.destructivo && !swapped) {
      throw new AppError(
        'DESTRUCTIVE',
        `El cambio eliminaría ${analysis.secciones_eliminadas.length ? 'las secciones ' + analysis.secciones_eliminadas.map(x => '«' + x + '»').join(', ') : analysis.lineas_quitadas + ' de ' + analysis.de_un_total_de + ' líneas'} de la página. El asistente no borra páginas ni vacía secciones. Si la persona pide borrar o dice que el equipo ya no existe, explícale que eso lo hace el responsable del libro en BookStack (queda en la papelera y el historial) y ofrece solo añadir una nota «Retirado» con replace_text sobre la primera línea, sin quitar contenido. Si quería cambiar algo concreto, usa replace_text o add_table_row sobre ese fragmento. Si pidió sustituir un procedimiento por otro, usa replace_section con heading (primer apartado que cambia), hasta (el último) y el procedimiento nuevo completo, con sus títulos.`,
      );
    }
    for (const l of repeatedRows)
      analysis.avisos.push(
        `Aviso: la tabla ya tenía una fila que empieza igual, «${shorten(l, 200)}», y quedarían las dos. Si es el mismo elemento, no añadas otra: repite la propuesta con replace_text sobre esa fila.`,
      );
    return analysis;
  }

  /** Avisa (y la primera vez lo devuelve al modelo) si la página queda con pasos repetidos o desordenados. */
  checkSteps(before, after, avisos, {owner, origin, page_id}) {
    const broken = brokenSteps(before, after);
    if (broken.length) {
      const detail = broken.slice(0, 5).join('; ');
      const turn = `pasos|${owner}|${origin.chat}|${origin.mensaje}|${page_id}`;
      if (origin.chat && countMisses(this.correctionHints, turn, true) === 1)
        throw new AppError(
          'STEPS_REPEATED',
          `Tal como está, la página quedaría con pasos repetidos o desordenados: ${detail}. Suele pasar cuando el texto nuevo ya trae un paso que sigue estando más abajo. Corrígelo TÚ y repite la propuesta entera: con replace_section, alarga hasta para que cubra también el paso antiguo, o quita del texto nuevo el paso repetido. Si es a propósito, repite la propuesta igual.`,
        );
      avisos.push(`Quedan pasos repetidos o desordenados: ${detail}.`);
    }
  }

  /** Lo que cambiaba la propuesta anterior sin guardar y esta ya no: la primera vez se rechaza para que el modelo lo corrija. */
  checkPrevious(previous, after, newName, {owner, origin, page_id}) {
    if (!previous) return [];
    const [previousId, v] = previous;
    const outline = v.isHtml ? htmlOutline : t => t;
    const lost = [
      ...lostSections(outline(v.origMarkdown), outline(v.markdown), after).map(x => `«${shorten(x, 80)}»`),
      ...(v.name && !newName ? [`el título nuevo «${shorten(v.name, 80)}»`] : []),
    ];
    const turn = `${owner}|${origin.chat}|${origin.mensaje}|${page_id}`;
    // Sin chat identificado no se sabe si es la misma conversación: solo se avisa en el resultado.
    if (lost.length && origin.chat && countMisses(this.correctionHints, turn, true) === 1)
      throw new AppError(
        'PREVIOUS_CHANGES_LOST',
        `Esta propuesta sustituye a la anterior (${previousId}), que no se ha guardado, y se pierde lo que aquella cambiaba en: ${lost.join(', ')}. Si la persona solo pedía un ajuste, repite TÚ ahora con corrige="${previousId}" y solo lo que cambia: lo demás se conserva. Si de verdad ya no quiere esos cambios, repite la propuesta igual.`,
      );
    return lost;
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
    const md = await this.api.get(`pages/${page.id}/export/markdown`, {}, {text: true, signal}).catch(e => {
      if (e?.code !== 'ACCESS_DENIED') throw e;
      throw new AppError(
        'ACCESS_DENIED',
        'La página está escrita en el editor visual y el usuario de BookStack del MCP no tiene permiso para exportarla, así que no se puede editar sin perder su formato. Dile a la persona que la edite en BookStack o que pida al administrador el permiso «Exportar contenido» para ese usuario.',
      );
    });
    // La exportación pone el título de la página como primera línea: guardarla así lo repetiría en el texto.
    const title = `# ${page.name}\n`;
    return {
      md: String(md).startsWith(title) ? String(md).slice(title.length).trimStart() : String(md),
      converted: true,
    };
  }

  /**
   * El MCP no recibe los ficheros que la persona adjunta en el chat, y los modelos se inventan su ruta («../images/red.png»).
   * Una imagen nueva que no está en la galería de BookStack se cambia por una marca visible con su descripción.
   * `current` es el Markdown actual de la página: lo que ya estaba no se toca.
   */
  async checkImages(texts, current, attached, who, signal) {
    const chat = this.attachments.list(who);
    const uploads = new Map();
    const bases = [this.config.public_url, this.config.base_url].filter(Boolean).map(u => new URL(u));
    const galleryPath = src => {
      try {
        const u = new URL(src, bases[0]);
        const b = bases.find(x => x.origin === u.origin);
        if (!b) return null;
        const path = originalPath(u.pathname.slice(b.pathname.replace(/\/$/, '').length));
        return path.startsWith('/uploads/images/') ? decodeURI(path) : null;
      } catch {
        return null;
      }
    };
    const sources = t => {
      const found = new Set();
      mapImages(t, ({src}) => {
        found.add(src);
      });
      return found;
    };
    const existing = sources(current);
    const valid = new Map(texts.flatMap(t => [...sources(t)]).map(src => [src, null]));
    const externalHosts = new Set();
    for (const src of valid.keys()) {
      const path = galleryPath(src);
      let ok;
      const n = ATTACHMENT.exec(src)?.[1];
      if (existing.has(src)) ok = true;
      else if (n) {
        const item = chat.find(x => x.n === Number(n));
        if (!item)
          throw new AppError(
            'UNKNOWN_ATTACHMENT',
            chat.length
              ? `No hay «${src}» en este chat: hay ${chat.length} captura(s), de adjunto:1 a adjunto:${chat.length}. Repite TÚ la propuesta con el número correcto.`
              : `No ha llegado ninguna captura de este chat al servidor. Repite TÚ la propuesta sin «${src}»: pon attached_images con las imágenes que adjuntó la persona y deja en su sitio la marca *(Captura pendiente: qué muestra)*.`,
          );
        uploads.set(item.n, item);
        ok = true;
      } else if (path) {
        // Si la galería no responde no se sabe: se deja la imagen como está.
        const r = await this.api.get('image-gallery', {'filter[path]': path, count: 1}, {signal}).catch(() => null);
        ok = !r || (r.data ?? []).length > 0;
      } else {
        const isExternal = /^https?:\/\//i.test(src) && !bases.some(b => src.startsWith(b.origin));
        if (isExternal) {
          try {
            externalHosts.add(new URL(src).host);
          } catch {
            // URL no estándar
          }
        }
        ok = /^data:image\//i.test(src) || isExternal || (/^https?:\/\//i.test(src) && /\/attachments\/\d+/.test(src));
      }
      valid.set(src, ok);
    }
    const missing = [];
    const out = texts.map(t => {
      // Marcas que el modelo ha escrito a mano y que no estaban ya en la página.
      for (const m of t.matchAll(/\*\(Captura pendiente: ([^\n*]{0,600})\)\*/g))
        if (!current.includes(m[0])) missing.push(m[1]);
      return mapImages(t, ({alt, src}) => {
        if (valid.get(src)) return undefined;
        const text = alt.replace(/[*|<>]/g, '').trim() || 'sin descripción';
        missing.push(text);
        return `*(Captura pendiente: ${text})*`;
      });
    });
    const left = chat.filter(x => !uploads.has(x.n)).map(x => `adjunto:${x.n}`);
    // Un hueco habiendo capturas del chat sin usar suele ser un descuido: se dice una vez por mensaje, y si insiste se respeta.
    const turn = `${who.owner}|${who.chat}|${who.mensaje}`;
    if (missing.length && left.length && countMisses(this.attachmentHints, turn, true) === 1)
      throw new AppError(
        'USE_ATTACHMENT',
        `${missing.length} captura(s) del texto no dicen qué imagen son (${missing.map(x => `«${shorten(x, 80)}»`).join(', ')}) y en este chat hay ${left.join(', ')}, que sí se pueden subir. Repite TÚ ahora la propuesta con ![qué se ve](adjunto:N) en el paso de cada una y attached_images=0. Si ninguna es esa imagen, repite la propuesta igual.`,
      );
    // Las que no han llegado al servidor: el modelo las declara y no puede dejar más huecos que capturas hay.
    if (missing.length > attached)
      throw new AppError(
        'TOO_MANY_IMAGES',
        `El texto tiene ${missing.length} captura(s) que no están en BookStack (${missing.map(x => `«${shorten(x, 80)}»`).join(', ')}) y attached_images dice que la persona adjuntó ${attached}. Repite TÚ ahora la propuesta: cuenta las imágenes que hay de verdad en sus mensajes, ponlo en attached_images y deja una sola marca por cada una, en el paso que muestra. Quita las demás: no pidas capturas que la persona no ha dado.`,
      );
    const alts = new Map();
    for (const t of out)
      mapImages(t, ({alt, src}) => {
        const n = Number(ATTACHMENT.exec(src)?.[1]);
        if (uploads.has(n) && !alts.has(n)) alts.set(n, alt.replace(/\s+/g, ' ').trim() || `Captura ${n}`);
      });
    const toUpload = [...alts].map(([n, alt]) => ({
      n,
      alt,
      data: uploads.get(n).data,
      type: uploads.get(n).type,
      hash: uploads.get(n).hash,
    }));
    return {
      texts: out,
      uploads: toUpload,
      detail: [
        ...(toUpload.length
          ? [`Sube ${toUpload.length} captura(s) del chat: ${toUpload.map(x => `«${shorten(x.alt, 80)}»`).join(', ')}`]
          : []),
        ...(externalHosts.size
          ? [
              `Enlaza imágenes externas (${[...externalHosts].join(', ')}): el navegador de cada lector hará peticiones a ese servidor.`,
            ]
          : []),
      ],
      notice: {
        ...(toUpload.length
          ? {
              capturas_del_chat: toUpload.map(x => `adjunto:${x.n}: ${x.alt}`),
              aviso_subida:
                'Estas capturas se suben a BookStack al aceptar. Di a la persona cuáles son y en qué paso van, y que compruebe que no se ve en ellas ninguna contraseña.',
            }
          : {}),
        ...(externalHosts.size
          ? {
              imagenes_externas: [...externalHosts],
              aviso_imagenes_externas: `La propuesta enlaza imágenes de otro servidor (${[...externalHosts].join(', ')}). Quien abra la página cargará esas imágenes desde fuera de BookStack; avisa a la persona antes de guardar.`,
            }
          : {}),
        ...(left.length && (toUpload.length || attached || missing.length)
          ? {
              capturas_sin_usar: `En este chat también hay ${left.join(', ')}. Si alguna es de esta página, repite la propuesta con ![qué muestra](adjunto:N) en su paso.`,
            }
          : {}),
        ...(missing.length
          ? {
              capturas_pendientes: missing,
              aviso_capturas:
                'Estas capturas no se pueden subir desde aquí: en el sitio de cada captura queda la marca «Captura pendiente: …». Dile a la persona que, después de guardar, edite la página en BookStack y pegue cada captura sobre su marca.',
            }
          : {}),
      },
    };
  }

  /** Vuelve a dejar una página como estaba antes del último cambio que guardó esta persona, si nadie la ha tocado después. */
  proposeUndo({page_id, ticket, aviso_persona}, signal, owner = null, origin = {}) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'update', page_id})}, async () => {
      this.checkEnabled();
      if (aviso_persona) this.checkText(aviso_persona);
      const u = this.undo.get(page_id);
      if (!u || u.owner !== owner)
        throw new AppError(
          'NOTHING_TO_UNDO',
          'No hay un cambio reciente de esta persona en esa página que se pueda deshacer desde aquí. Se puede restaurar una revisión anterior en BookStack, en el historial de la página. Una página recién creada no se deshace: la borra el responsable del libro.',
        );
      // El texto guardado es lo que veía otra cuenta de BookStack: con esta puede no tener derecho a verlo.
      if (u.credential !== this.credential)
        throw new AppError(
          'ACCESS_DENIED',
          'El token de BookStack de esta persona ha cambiado desde que guardó ese cambio, así que no se puede deshacer desde aquí. Se puede restaurar una revisión anterior en BookStack, en el historial de la página.',
        );
      const page = await this.api.get(`pages/${page_id}`, {}, {signal});
      if (typeof page.raw_html === 'string') page.html = page.raw_html;
      await this.allowed(page.book_id, signal);
      if (page.revision_count !== u.revision)
        throw new AppError(
          'STALE',
          'La página ha cambiado después de ese cambio: deshacerlo entero borraría lo posterior. Lee la página y propón con operations quitar solo lo que sobra, o que se restaure la revisión en BookStack.',
        );
      const tk = this.checkTicket(ticket);
      const entry = {
        cambio: `Deshecho el cambio anterior: ${shorten(u.cambio, 300)}`,
        ticket: tk,
        deshacer: `Restaurar la revisión ${page.revision_count} desde el historial de la página`,
      };
      const author = this.authorOf(owner, origin);
      const markdown = u.isHtml
        ? addHtmlChangelog(u.markdown, entry, author)
        : addChangelog(u.markdown.replace(/\r\n/g, '\n').split('\n'), entry, author).join('\n');
      const what = [
        'Deja el texto como estaba antes del último cambio',
        ...(u.name !== page.name ? [`Vuelve a llamarse «${u.name}»`] : []),
        ...((u.chapter_id ?? null) !== (page.chapter_id ?? null) ? ['Vuelve al sitio donde estaba'] : []),
        `Se deshace: «${shorten(u.cambio, 200)}»`,
      ];
      const moved = (u.chapter_id ?? null) !== (page.chapter_id ?? null);
      const id = this.store({
        owner,
        ...origin,
        kind: 'update',
        isHtml: Boolean(u.isHtml),
        page_id,
        ticket: tk,
        book_id: page.book_id,
        revision: page.revision_count,
        origMarkdown: String(u.isHtml ? (page.html ?? '') : (page.markdown ?? '')),
        markdown,
        tags: u.tags,
        cambio: entry.cambio,
        previo: {name: page.name, chapter_id: page.chapter_id, tags: tagList(page.tags)},
        ...(u.name !== page.name ? {name: u.name} : {}),
        ...(moved && u.chapter_id ? {chapter_id: u.chapter_id} : {}),
        ...(moved && !u.chapter_id ? {sin_capitulo: true} : {}),
        summary: cut(entry.cambio, 170),
        detalle: [...what, ...personNote(aviso_persona)],
      });
      return {
        aplicado: false,
        estado: 'Propuesta pendiente de confirmación: todavía no se ha guardado nada.',
        change_id: id,
        pagina: {id: page.id, nombre: page.name, url: `${this.config.public_url}/link/${page.id}`},
        resumen: what,
        contenido: previewText(markdown, 25000),
        caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
        modo_prueba: this.config.write_dry_run,
        siguiente_paso:
          'Di a la persona qué cambio se deshace y pregunta si lo aplicas. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
      };
    });
  }

  /** Aviso de las demás páginas que siguen teniendo las órdenes que esta propuesta quita. */
  alsoIn(analysis, page_id) {
    const also = this.index?.pagesWith?.(analysis.ordenes_quitadas, page_id) ?? [];
    if (!also.length) return {};
    return {
      tambien_en: {
        aviso:
          'Estas otras páginas siguen teniendo órdenes que esta propuesta quita. Díselo a la persona y pregúntale si también hay que cambiarlas.',
        paginas: also.slice(0, 10).map(p => ({
          ...p,
          textos: p.textos.slice(0, 3).map(t => shorten(t, 120)),
          url: `${this.config.public_url}/link/${p.id}`,
        })),
        ...(also.length > 10 ? {y_mas: also.length - 10} : {}),
      },
    };
  }

  proposeUpdate(
    {
      page_id,
      attached_images = 0,
      operations = [],
      changelog,
      ticket,
      tags,
      summary,
      name,
      chapter_id,
      chapter_name,
      create_chapter = false,
      aviso_persona,
      corrige,
    },
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'update', page_id})}, async () => {
      this.checkEnabled();
      const before = [...this.pending].find(
        ([, v]) =>
          v.kind === 'update' &&
          v.page_id === page_id &&
          v.pedido &&
          v.credential === this.credential &&
          sameConversation(v, {owner, ...origin}),
      );
      if (corrige) {
        if (before?.[0] !== corrige)
          throw new AppError(
            'INVALID',
            'corrige debe ser el change_id de la última propuesta sin guardar de esta página en esta conversación, y esa ya no está. Repite TÚ la propuesta completa, sin corrige.',
          );
        // Corregir suma: primero lo que ya se había propuesto y después lo nuevo.
        const p = before[1].pedido;
        operations = [...p.operations, ...operations];
        if (operations.length > MAX_OPERATIONS)
          throw new AppError(
            'INVALID',
            `Son demasiadas correcciones seguidas (${operations.length} cambios). Guarda lo que ya está bien o repite la propuesta completa con replace_section, sin corrige.`,
          );
        changelog = {...p.changelog, ...changelog};
        ticket ??= p.ticket;
        tags = p.tags || tags ? {...p.tags, ...tags} : undefined;
        name ??= p.name;
        if (!chapter_id && !chapter_name) ({chapter_id, chapter_name, create_chapter} = p);
        attached_images = Math.max(attached_images, p.attached_images);
        summary ??= p.summary;
        aviso_persona ??= p.aviso_persona;
      }
      const pedido = {
        operations,
        changelog,
        ticket,
        tags,
        name,
        chapter_id,
        chapter_name,
        create_chapter,
        attached_images,
        summary,
        aviso_persona,
      };
      const own = takeChangelogRows(operations);
      if (own.fromRow) {
        operations = own.operations;
        changelog = {...own.fromRow, ...changelog, ...(ticket ? {ticket} : {})};
      }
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
      // En páginas del editor visual, BookStack devuelve `raw_html` (la fuente con inclusiones {{@N}} intactas)
      // y `html` (ya renderizado, con inclusiones expandidas con los permisos del token). Editar siempre `raw_html`
      // evita aplanar inclusiones y exponer contenido restringido.
      const renderedHtml = typeof page.html === 'string' ? page.html : '';
      if (typeof page.raw_html === 'string') page.html = page.raw_html;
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
      if (chapterTarget?.create_new) this.checkText(chapterTarget.chapter_name);
      if (summary) this.checkText(summary);
      if (aviso_persona) this.checkText(aviso_persona);
      if (tags) this.checkText(tagsText(tags));
      const isHtml = !page.markdown && typeof page.html === 'string' && page.html.trim().length > 0;
      if (isHtml) {
        const origHtml = page.html.replace(/\r\n/g, '\n');
        const slots = operations.flatMap((o, i) => [
          ...['markdown', 'replace'].filter(k => o[k] !== undefined).map(k => ({i, k, text: o[k]})),
          ...(o.row ?? []).map((text, cell) => ({i, cell, text})),
        ]);
        const images = await this.checkImages(
          slots.map(s => s.text),
          origHtml,
          attached_images,
          {owner, chat: origin.chat, mensaje: origin.mensaje},
          signal,
        );
        operations = operations.map(o => ({...o, ...(o.row ? {row: [...o.row]} : {})}));
        slots.forEach((s, n) => {
          if (s.k) operations[s.i][s.k] = images.texts[n];
          else operations[s.i].row[s.cell] = images.texts[n];
        });
        let curHtml = origHtml;
        const preview = [];
        const repeatedRows = [];
        const inSubsection = [];
        for (const op of operations) {
          this.checkText(
            String(op.markdown ?? '') + '\n' + String(op.replace ?? '') + '\n| ' + (op.row ?? []).join(' | ') + ' |',
          );
          let r;
          try {
            r = applyHtmlOp(curHtml, op);
          } catch (err) {
            if (err instanceof AppError && /\{\{\s*@\d+/.test(origHtml) && renderedHtml && renderedHtml !== origHtml) {
              const target = String(op.find ?? op.heading ?? '').trim();
              if (target && htmlOutline(renderedHtml).includes(target) && !htmlOutline(origHtml).includes(target)) {
                const refs = [...new Set([...origHtml.matchAll(/\{\{\s*@(\d+)/g)].map(m => m[1]))];
                throw new AppError(
                  'INCLUDED_CONTENT',
                  `«${shorten(target, 120)}» no pertenece a esta página: viene incluido desde otra página mediante ${refs.map(id => `{{@${id}}}`).join(', ')}. Edita la página de origen (${refs.map(id => `id ${id}`).join(', ')}) para modificarlo sin romper la inclusión.`,
                );
              }
            }
            throw err;
          }
          repeatedRows.push(...(r.repetidas ?? []));
          if (r.dentro_de) inSubsection.push([op.heading, r.dentro_de]);
          this.checkActiveHtml([curHtml], [r.html], {html: true});
          if (r.filas && op.replace !== '') this.checkText(r.filas.join('\n'));
          if (op.op === 'replace_text' && op.replace) this.checkText(r.despues);
          curHtml = r.html;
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
        if (operations.length || chapterTarget || newName || changelog || ticket) {
          changelog = {
            ...changelog,
            cambio:
              changelog?.cambio ||
              (summary?.trim().length >= 3 && shorten(summary.replace(/\s+/g, ' ').trim(), 300)) ||
              describeChange(operations, newName, chapterTarget) ||
              'Etiquetas actualizadas',
            ticket: tk,
          };
        }
        if (changelog && !changelog.deshacer)
          changelog = {
            ...changelog,
            deshacer: `Restaurar la revisión ${page.revision_count} desde el historial de la página`,
          };
        const editedHtml = curHtml;
        if (editedHtml === origHtml && !tags && !chapterTarget && !newName)
          throw new AppError('NO_CHANGE', 'El cambio propuesto no modifica la página.');
        const outline = htmlOutline(origHtml);
        const analysis = this.checkLosses(
          outline,
          htmlOutline(editedHtml),
          operations.map(o => (o.find ? {...o, find: htmlOutline(o.find)} : o)),
          repeatedRows,
        );
        analysis.avisos.push(...subsectionNotices(inSubsection));
        let finalHtml = editedHtml;
        if (changelog) {
          this.checkText(Object.values(changelog).join(' '));
          finalHtml = addHtmlChangelog(editedHtml, changelog, this.authorOf(owner, origin));
          preview.push({
            operacion: 'registro_de_cambios',
            seccion: CHANGELOG,
            despues: changelogLine(changelog, this.authorOf(owner, origin)),
          });
        }
        const finalOutline = htmlOutline(finalHtml);
        this.checkSteps(outline, finalOutline, analysis.avisos, {owner, origin, page_id});
        const lost = corrige ? [] : this.checkPrevious(before, finalOutline, newName, {owner, origin, page_id});
        const newTags = tags ? mergeTags(page.tags ?? [], tags) : undefined;
        if (tags) preview.push({operacion: 'etiquetas', despues: newTags.map(t => `${t.name}: ${t.value}`).join(', ')});
        const id = this.store({
          owner,
          ...origin,
          pedido,
          kind: 'update',
          isHtml: true,
          page_id,
          ticket: tk,
          book_id: page.book_id,
          revision: page.revision_count,
          origMarkdown: origHtml,
          markdown: finalHtml,
          uploads: images.uploads,
          tags: newTags,
          cambio: changelog?.cambio || 'Etiquetas actualizadas',
          previo: {name: page.name, chapter_id: page.chapter_id, tags: tagList(page.tags)},
          ...(newName ? {name: newName} : {}),
          ...(chapterTarget && !chapterTarget.create_new ? {chapter_id: chapterTarget.chapter_id} : {}),
          ...(chapterTarget?.create_new ? {create_chapter_name: chapterTarget.chapter_name} : {}),
          summary: cut(summary || preview.map(v => v.operacion).join(', '), 170),
          detalle: [
            ...describeOps(preview),
            ...images.detail,
            ...analysis.avisos.filter(a => FORM_NOTICE.test(a)),
            ...personNote(aviso_persona),
          ],
        });
        return {
          aplicado: false,
          estado: 'Propuesta pendiente de confirmación: todavía no se ha guardado nada.',
          formato: 'html',
          change_id: id,
          pagina: {
            id: page.id,
            nombre: page.name,
            url: `${this.config.public_url}/link/${page.id}`,
            revision_actual: page.revision_count,
          },
          ...(lost.length
            ? {
                ya_no_incluye: `Sustituye a una propuesta anterior sin guardar, y ya no incluye lo que aquella cambiaba en: ${lost.join(', ')}. Díselo a la persona.`,
              }
            : {}),
          para_corregir: `Si la persona pide un ajuste antes de guardar, repite con corrige="${id}" y solo lo que cambia: el resto de esta propuesta se conserva.`,
          resumen: [
            ...analysis.avisos,
            'Se conserva el formato HTML nativo del editor visual de BookStack (sin convertir a Markdown).',
          ],
          cambios: preview.map(({nuevo, ...v}) => v),
          ...this.alsoIn(analysis, page.id),
          ...images.notice,
          caduca_en_segundos: Math.round(this.config.proposal_ttl_ms / 1000),
          modo_prueba: this.config.write_dry_run,
          siguiente_paso:
            'Enseña a la persona el «resumen» tal cual (con sus avisos) y los cambios, y pregunta si los aplicas. Si un aviso contradice lo que pidió, corrige la propuesta antes de preguntar. Solo si responde que sí, llama a apply_change con este change_id y confirmed=true.',
        };
      }
      const {md, converted} = await this.markdownOf(page, signal);
      // Se revisan juntos todos los textos que añaden las operaciones y se devuelven a su sitio.
      const slots = operations.flatMap((o, i) => [
        ...['markdown', 'replace'].filter(k => o[k] !== undefined).map(k => ({i, k, text: o[k]})),
        ...(o.row ?? []).map((text, cell) => ({i, cell, text})),
      ]);
      const images = await this.checkImages(
        slots.map(s => s.text),
        md,
        attached_images,
        {owner, chat: origin.chat, mensaje: origin.mensaje},
        signal,
      );
      operations = operations.map(o => ({...o, ...(o.row ? {row: [...o.row]} : {})}));
      slots.forEach((s, n) => {
        if (s.k) operations[s.i][s.k] = images.texts[n];
        else operations[s.i].row[s.cell] = images.texts[n];
      });
      let lines = md.replace(/\r\n/g, '\n').split('\n');
      const preview = [];
      const repeatedRows = [];
      const inSubsection = [];
      for (const op of operations) {
        this.checkText(
          String(op.markdown ?? '') + '\n' + String(op.replace ?? '') + '\n| ' + (op.row ?? []).join(' | ') + ' |',
        );
        const r = applyOp(lines, op);
        repeatedRows.push(...(r.repetidas ?? []));
        if (r.dentro_de) inSubsection.push([op.heading, r.dentro_de]);
        this.checkCodeBlocks(lines, r.lines);
        this.checkActiveHtml(lines, r.lines);
        // Con su contexto: la cabecera de la tabla, o la línea completa donde cae el texto sustituido.
        if (r.filas && op.replace !== '') this.checkText(r.filas.join('\n'));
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
          cambio:
            changelog?.cambio ||
            (summary?.trim().length >= 3 && shorten(summary.replace(/\s+/g, ' ').trim(), 300)) ||
            describeChange(operations, newName, chapterTarget) ||
            'Etiquetas actualizadas',
          ticket: tk,
        };
      }
      if (changelog && !changelog.deshacer)
        changelog = {
          ...changelog,
          deshacer: `Restaurar la revisión ${page.revision_count} desde el historial de la página`,
        };
      const edited = lines.join('\n'); // sin la línea del registro, para juzgar solo lo que pidió la persona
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
      // Se compara SIN la fila nueva del registro: si las operaciones no cambian el texto, no hay nada que guardar.
      if (edited === md.replace(/\r\n/g, '\n') && !tags && !chapterTarget && !newName)
        throw new AppError('NO_CHANGE', 'El cambio propuesto no modifica la página.');
      const analysis = this.checkLosses(md.replace(/\r\n/g, '\n'), edited, operations, repeatedRows);
      analysis.avisos.push(...subsectionNotices(inSubsection));
      this.checkSteps(md, markdown, analysis.avisos, {owner, origin, page_id});
      const lost = corrige ? [] : this.checkPrevious(before, markdown, newName, {owner, origin, page_id});
      const id = this.store({
        owner,
        ...origin,
        pedido,
        kind: 'update',
        page_id,
        ticket: tk,
        book_id: page.book_id,
        revision: page.revision_count,
        origMarkdown: md,
        markdown,
        uploads: images.uploads,
        tags: newTags,
        cambio: changelog?.cambio || 'Etiquetas actualizadas',
        previo: {name: page.name, chapter_id: page.chapter_id, tags: tagList(page.tags)},
        ...(newName ? {name: newName} : {}),
        ...(chapterTarget && !chapterTarget.create_new ? {chapter_id: chapterTarget.chapter_id} : {}),
        ...(chapterTarget?.create_new ? {create_chapter_name: chapterTarget.chapter_name} : {}),
        summary: cut(summary || preview.map(v => v.operacion).join(', '), 170),
        detalle: [
          ...describeOps(preview),
          ...images.detail,
          ...analysis.avisos.filter(a => FORM_NOTICE.test(a)),
          ...personNote(aviso_persona),
        ],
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
        ...(lost.length
          ? {
              ya_no_incluye: `Sustituye a una propuesta anterior sin guardar, y ya no incluye lo que aquella cambiaba en: ${lost.join(', ')}. Díselo a la persona.`,
            }
          : {}),
        para_corregir: `Si la persona pide un ajuste antes de guardar, repite con corrige="${id}" y solo lo que cambia: el resto de esta propuesta se conserva.`,
        resumen: analysis.avisos.length
          ? analysis.avisos
          : ['Solo añade contenido; no quita ni cambia nada existente.'],
        cambios: preview.map(({nuevo, ...v}) => v),
        ...this.alsoIn(analysis, page.id),
        ...images.notice,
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
    {book_id, book_name, chapter_id, name, description, tags, summary, ticket, aviso_persona},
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
      this.checkText([cleanName, description ?? '', summary ?? '', tagsText(tags), aviso_persona ?? ''].join('\n'));
      const detalle = personNote(aviso_persona);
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
          detalle,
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
      const dup = siblings.find(c => fold(cleanChapter(c.name)) === fold(cleanName));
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
        detalle,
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
    const same = books.filter(b => fold(cleanBook(b.name)) === fold(cleanBook(name)));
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
    {name, description, tags, shelf_id, shelf_name, create_shelf, summary, ticket, aviso_persona},
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'create_book', name})}, async () => {
      this.checkEnabled();
      const tk = this.checkTicket(ticket);
      const cleanName = cleanBook(name);
      if (!cleanName || cleanName.length < 2) throw new AppError('INVALID', 'Indica un nombre válido para el libro.');
      this.checkText(
        [cleanName, description ?? '', summary ?? '', tagsText(tags), shelf_name ?? '', aviso_persona ?? ''].join('\n'),
      );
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
        detalle: personNote(aviso_persona),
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
  proposeShelf({name, description, tags, summary, ticket, aviso_persona}, signal, owner = null, origin = {}) {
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
      this.checkText([cleanName, description ?? '', summary ?? '', tagsText(tags), aviso_persona ?? ''].join('\n'));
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
        detalle: personNote(aviso_persona),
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
      attached_images = 0,
      markdown,
      tags,
      summary,
      changelog,
      aviso_persona,
    },
    signal,
    owner = null,
    origin = {},
  ) {
    return this.withRollbackOnError({owner, ...origin, target: targetOf({kind: 'create', name})}, async () => {
      this.checkEnabled();
      name = String(name ?? '').trim();
      if (!name) throw new AppError('INVALID', 'Indica el título de la página nueva.');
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
      this.checkActiveHtml([], markdown.split('\n'));
      const images = await this.checkImages(
        [markdown],
        '',
        attached_images,
        {owner, chat: origin.chat, mensaje: origin.mensaje},
        signal,
      );
      markdown = images.texts[0];
      const tk = this.checkTicket(changelog?.ticket);
      this.checkText(
        [
          String(name),
          [newBook?.create_book_name, newBook?.create_shelf_name, chap?.create_new && chap.chapter_name]
            .filter(Boolean)
            .join('\n'),
          aviso_persona ?? '',
          markdown,
          Object.values(changelog ?? {}).join(' '),
          summary ?? '',
          tagsText(tags),
        ].join('\n'),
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
      const outline = listHeadings(own.lines)
        .filter(h => h.level <= 2 && h.text !== name)
        .map(h => h.text)
        .slice(0, 12);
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
        uploads: images.uploads,
        tags: tags ? mergeTags([], tags) : [],
        summary: cut(summary || 'Página creada vía asistente', 170),
        detalle: [
          `Contenido: ${Array.from(markdown).length} caracteres${outline.length ? `, con los apartados ${outline.map(t => `«${shorten(t, 60)}»`).join(', ')}` : ''}`,
          ...images.detail,
          ...(similar.length ? [`Ya hay páginas parecidas: ${similar.map(x => `«${x.nombre}»`).join(', ')}`] : []),
          ...personNote(aviso_persona),
        ],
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
        ...images.notice,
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
    // Se preparó con lo que veía otra cuenta de BookStack: no se guarda con los permisos de esta.
    if (p.credential !== this.credential)
      throw new AppError(
        'ACCESS_DENIED',
        'El token de BookStack de esta persona ha cambiado desde que se preparó la propuesta. Vuelve a proponer el cambio y enséñaselo.',
      );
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
  async describeForConfirmation(change_id, owner, signal, messageId) {
    const ids = [
      ...new Set(
        String(change_id)
          .split(/[\s,;]+/)
          .filter(Boolean),
      ),
    ];
    if (ids.length > MAX_CHANGES_PER_APPLY)
      throw new AppError('INVALID', `Como mucho ${MAX_CHANGES_PER_APPLY} cambios a la vez.`);
    const proposals = ids.map(id =>
      messageId ? this.confirmable(id, owner, messageId, false) : this.getLiveProposal(id, owner),
    );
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
    const deletes = proposals.filter(p => p.kind === 'delete_page');
    const ordered = [...deletes, ...proposals.filter(p => p.kind !== 'delete_page')];
    const lines = [];
    for (const p of ordered) {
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
        delete_page: async () =>
          `[BORRAR → PAPELERA] Página «${p.name}» (ID ${p.page_id}, ${p.lineas} líneas; recuperable desde la papelera) en ${where}`,
        create: async () => `Página nueva «${p.name}» en ${where}`,
        create_chapter: async () => `Capítulo nuevo «${p.name}» en el libro ${book}`,
        update_chapter: async () => `Modificar el capítulo ${await nameOf('chapters', p.chapter_id)}`,
        create_book: async () =>
          `Libro nuevo «${p.name}»${p.shelf_id ? ` en el estante ${await nameOf('shelves', p.shelf_id)}` : ''}`,
        create_shelf: async () => `Estante nuevo «${p.name}»`,
      }[p.kind];
      // Resumen objetivo calculado por el servidor (no depende del extracto de 220 car. ni del texto del modelo).
      const risk = (() => {
        if (p.kind !== 'update' && p.kind !== 'create') return '';
        const before = p.kind === 'update' ? String(p.origMarkdown ?? '') : '';
        const after = String(p.markdown ?? '');
        const hostOf = u => {
          try {
            return new URL(u, 'https://x.invalid').host.toLowerCase();
          } catch {
            return '';
          }
        };
        const ownHosts = new Set([hostOf(this.config.public_url), hostOf(this.config.base_url)].filter(Boolean));
        const domainsOf = s => {
          const set = new Set();
          // El dominio de verdad, como lo abre el navegador: «https://wiki.example.com@otro.test» y «//otro.test» van a otro.test.
          for (const m of decodeHtml(s).matchAll(
            /https?:[\\/]{1,9}[^\s"'<>()[\]`|]{1,4000}|(?<=[("'=]\s{0,3})[\\/]{2}(?=[^\s"'<>()/]{1,4000}\.)[^\s"'<>()[\]`|]{1,4000}/gi,
          )) {
            const h = hostOf(m[0].replace(/[.,;:!?*_~]+$/, ''));
            if (h && h !== 'x.invalid' && !ownHosts.has(h)) set.add(h);
          }
          return set;
        };
        const prevDom = domainsOf(before);
        const newDom = [...domainsOf(after)].filter(h => !prevDom.has(h)).slice(0, 5);
        const fences = s =>
          p.isHtml ? (s.match(/<pre\b/gi) ?? []).length : Math.floor((s.match(/^\s*(?:```|~~~)/gm) ?? []).length / 2);
        const newCode = Math.max(0, fences(after) - fences(before));
        // Añadido y quitado: lo que cambia entre el prefijo y el sufijo comunes (sin diff completo, coste lineal).
        let pre = 0;
        while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++;
        let suf = 0;
        while (
          suf < before.length - pre &&
          suf < after.length - pre &&
          before[before.length - 1 - suf] === after[after.length - 1 - suf]
        )
          suf++;
        const added = after.length - pre - suf;
        const removed = before.length - pre - suf;
        const parts = [
          p.kind === 'create' ? `${after.length} car.` : `+${added} / −${removed} car.`,
          ...(newCode > 0 ? [`${newCode} bloque(s) de código nuevo(s)`] : []),
          ...(newDom.length ? [`dominios externos nuevos: ${newDom.join(', ')}`] : []),
        ];
        return `\n  – Resumen servidor: ${parts.join(' · ')}`;
      })();
      // Solo hechos del servidor: el resumen del modelo podría contradecirlos (p. ej. un capítulo «nuevo» que ya existía).
      const detail = p.detalle?.length
        ? `\n${p.detalle.map(d => `  – ${d}`).join('\n')}`
        : p.kind === 'update'
          ? `\n  ${p.summary}`
          : '';
      lines.push(`• ${await what()}${p.ticket ? ` [${p.ticket}]` : ''}${detail}${risk}`);
    }
    const header = deletes.length
      ? proposals.length > 1
        ? `ATENCIÓN: este lote incluye ${deletes.length} borrado(s) de página (van a la papelera de BookStack). ¿Confirmas todos los cambios?\n`
        : 'ATENCIÓN: vas a enviar una página a la papelera de BookStack. ¿Confirmas el borrado?\n'
      : '¿Guardar en BookStack?\n';
    return `${header}${lines.join('\n')}`;
  }

  /** Otras propuestas vivas de la misma conversación: para confirmar con un solo «sí» un cambio que toca varias páginas. */
  otherPending(requester, exceptId) {
    const now = Date.now();
    return [...this.pending]
      .filter(
        ([k, v]) =>
          k !== exceptId && v.expires >= now && v.credential === this.credential && sameConversation(v, requester),
      )
      .map(([k, v]) => ({
        change_id: k,
        sobre: v.kind === 'update' ? `página ${v.page_id}` : `«${shorten(v.name ?? '', 80)}»`,
      }));
  }

  /**
   * La propuesta existe, es de esta persona y la persona ha contestado después de verla.
   * verified: la persona aceptó en un formulario del cliente (elicitation); no hace falta que conteste en otro mensaje.
   * chatId: el chat desde el que se aplica (undefined solo al describir el formulario, que no aplica nada).
   */
  confirmable(change_id, owner, messageId, verified = false, chatId = undefined) {
    const p = this.getLiveProposal(change_id, owner);
    // Sin formulario, el «sí» tiene que llegar en el mismo chat donde se enseñó la propuesta.
    if (!verified && p.chat && chatId !== undefined && chatId !== p.chat) {
      throw new AppError(
        'NOT_CONFIRMED',
        'Esa propuesta se preparó en otro chat: la persona solo puede confirmarla en el chat donde la vio. Prepárala de nuevo aquí y enséñasela.',
      );
    }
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
    const proposals = ids.map(id =>
      this.confirmable(id, owner, requester.mensaje, requester.verificada, requester.chat ?? ''),
    );
    if (proposals.some(p => p.kind === 'delete_page') && !this.config.allow_delete)
      throw new AppError('DELETE_DISABLED', 'El borrado de páginas está desactivado en este servidor MCP.');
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
                `Se han guardado ${done.length} de ${ids.length} cambios (${done.map(d => d.change_id).join(', ')}). ${
                  // Sin respuesta de BookStack no se puede afirmar que no se guardó: repetirlo podría duplicarlo.
                  e.code === 'UNCERTAIN' ? `El cambio ${id} está sin confirmar` : `El cambio ${id} no se ha guardado`
                }: ${e.message}${i + 1 < ids.length ? ` Sin intentar: ${ids.slice(i + 1).join(', ')}.` : ''}`,
              );
            }
          }
          if (this.config.write_dry_run)
            return {
              aplicado: false,
              modo_prueba: true,
              cambios: done,
              mensaje: `Modo prueba: ninguno de los ${ids.length} cambios se ha escrito.`,
            };
          return {aplicado: true, cambios: done, mensaje: `Guardados los ${ids.length} cambios.`};
        },
        signal,
      );
    } finally {
      for (const p of proposals) p.inFlight = false;
    }
  }

  /** Propone enviar una página a la papelera de BookStack (solo si BOOKSTACK_ALLOW_DELETE=true). */
  async proposeDeletePage({page_id, motivo, ticket, aviso_persona}, signal, owner = null, origin = {}) {
    this.checkEnabled();
    if (!this.config.allow_delete)
      throw new AppError('DELETE_DISABLED', 'El borrado de páginas está desactivado en este servidor MCP.');
    const t = this.checkTicket(ticket);
    if (findSecret(`${motivo ?? ''} ${aviso_persona ?? ''}`))
      throw new AppError('SECRET_DETECTED', 'El motivo o aviso parece contener un secreto.');
    const page = await this.api.get(`pages/${page_id}`, {}, {signal});
    await this.allowed(page.book_id, signal, {fresh: true});
    const lineas = (page.markdown || htmlToText(page.html)).split('\n').length;
    const detail = [
      ...(motivo ? [`Motivo: ${shorten(String(motivo).replace(/\s+/g, ' ').trim(), 250)}`] : []),
      ...personNote(aviso_persona),
    ];
    const change_id = this.store({
      kind: 'delete_page',
      page_id: page.id,
      book_id: page.book_id,
      chapter_id: page.chapter_id || null,
      name: page.name,
      lineas,
      motivo: motivo ? shorten(String(motivo).trim(), 300) : '',
      revision: page.revision_count,
      updated_at: page.updated_at,
      ticket: t,
      detalle: detail,
      summary: `Enviar a la papelera «${page.name}»`,
      owner,
      chat: origin.chat ?? null,
      mensaje: origin.mensaje ?? null,
    });
    return {
      aplicado: false,
      estado: 'Propuesta de borrado pendiente de confirmación: la página todavía NO se ha borrado.',
      change_id,
      pagina: {
        id: page.id,
        nombre: page.name,
        book_id: page.book_id,
        chapter_id: page.chapter_id || null,
        lineas,
        revision_actual: page.revision_count,
      },
      resumen: [
        `Enviar a la papelera de BookStack la página «${page.name}» (${lineas} líneas; recuperable desde la papelera).`,
        ...detail,
      ],
      siguiente_paso:
        'Enseña esta propuesta de borrado en el chat y pregunta confirmación explícita. Llama a apply_change solo cuando la persona responda que sí en un mensaje posterior.',
    };
  }

  /** Falla con STALE si la página o el capítulo cambió desde la propuesta (sin escribir nada). */
  async checkFresh(p, signal) {
    if (p.kind === 'update' || p.kind === 'delete_page') {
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
    const p = this.confirmable(change_id, owner, requester.mensaje, requester.verificada, requester.chat ?? '');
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
            : p.kind === 'delete_page'
              ? this.deletePage(p, record, signal)
              : p.kind.endsWith('chapter')
                ? this.saveChapter(p, record, signal)
                : this.savePage(p, record, signal);
      const result = locked ? await save() : await this.runExclusive(lockKeysOf(p), save, signal);
      this.pending.delete(change_id);
      return result;
    } catch (e) {
      // Colocar un libro ya creado se puede repetir sin riesgo (añadirlo dos veces al estante no duplica nada).
      if (e?.code === 'STALE' || (e?.code === 'UNCERTAIN' && !p.placing)) this.pending.delete(change_id);
      // Falló una lectura entre dos escrituras: algo ya está creado y hay que decirlo.
      if (['PARTIAL', 'UNCERTAIN'].includes(e?.code) || !this.createdBy(p).length) throw e;
      throw new AppError(
        'PARTIAL',
        `${e?.message ?? 'Fallo interno.'} Sí se ha creado ${this.createdBy(p).join(', ')}; el resto no se ha guardado. Repite apply_change con el mismo change_id para terminarlo, sin crear nada dos veces.`,
      );
    } finally {
      p.inFlight = false;
    }
  }

  /** Lo que ya ha creado esta propuesta (estante, libro, capítulo) antes de terminar. */
  createdBy(p) {
    return [
      p.createdShelfName && `el estante «${p.createdShelfName}»`,
      p.createdBookName && `el libro «${p.createdBookName}»`,
      p.createdChapterName && `el capítulo «${p.createdChapterName}»`,
    ].filter(Boolean);
  }

  /** Única salida hacia BookStack: si no se sabe si se guardó, lo dice y lo deja anotado. */
  async sendWrite(p, record, metodo, path, body, signal) {
    try {
      return await this.api.send(metodo, path, body, {signal});
    } catch (e) {
      const created = this.createdBy(p);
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

  /** Sube las capturas de una propuesta ya aceptada. La que falle queda como «Captura pendiente»: el texto se guarda igual. */
  async uploadImages(p, page_id, record, signal) {
    p.uploaded ??= new Map();
    for (const x of p.uploads) {
      if (p.uploaded.has(x.n)) continue; // ya se subió en un intento anterior
      try {
        const img = await this.api.uploadImage({page_id, name: cut(x.alt, 170), data: x.data, type: x.type}, {signal});
        if (!/^https?:\/\/[^\s()<>"]+$/.test(img?.url ?? '')) throw new AppError('BAD_RESPONSE', 'Sin url.');
        p.uploaded.set(x.n, img.url);
        record({kind: 'upload_image', page_id, image_id: img.id, bytes: x.data.length, sha256: x.hash});
      } catch (e) {
        p.uploadError = e.code;
        record({kind: 'upload_image', page_id, resultado: 'error', error: e.code});
      }
    }
  }

  /** Capítulo del libro con exactamente ese nombre, si existe. */
  async findChapterByName(book_id, name, signal) {
    const list = (await this.api.get('chapters', {'filter[book_id]': book_id, count: 500}, {signal}))?.data ?? [];
    return list.find(
      c =>
        (c.book_id === undefined || c.book_id === book_id) && fold(cleanChapter(c.name)) === fold(cleanChapter(name)),
    );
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
      // Los libros del estante que esta cuenta no ve no salen en la lista. BookStack 25.11 y posteriores los conservan
      // (BookshelfRepo::updateBooks); en versiones anteriores, enviar la lista sin ellos los quita del estante.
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

  async deletePage(p, record, signal) {
    if (!this.config.allow_delete)
      throw new AppError('DELETE_DISABLED', 'El borrado de páginas está desactivado en este servidor MCP.');
    await this.checkFresh(p, signal);
    await this.sendWrite(p, record, 'DELETE', `pages/${p.page_id}`, null, signal);
    this.index?.removePage(p.page_id);
    this.structure.invalidate();
    this.undo.delete(p.page_id);
    record({
      event: 'bookstack_delete',
      kind: 'delete_page',
      page_id: p.page_id,
      book_id: p.book_id,
      ...(p.motivo ? {motivo: p.motivo} : {}),
    });
    return {
      aplicado: true,
      borrada: true,
      pagina: {id: p.page_id, nombre: p.name},
      mensaje: `Página «${p.name}» enviada a la papelera de BookStack (se puede restaurar desde Ajustes → Papelera).`,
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
    const parent = p.chapter_id ? {chapter_id: p.chapter_id} : isNew || p.sin_capitulo ? {book_id} : {};
    // Una captura se sube asociada a su página: si la página es nueva, primero se crea y después se completa.
    const uploads = p.uploads ?? [];
    if (!isNew && uploads.length) await this.uploadImages(p, p.page_id, record, signal);
    const text = uploads.length ? placeUploads(p) : p.markdown;
    const body = {
      changelog: revisionNote(p.ticket ? `${p.ticket}: ${p.summary}` : p.summary),
      ...parent,
      ...(p.name ? {name: p.name} : {}),
      ...(isNew || p.markdown !== p.origMarkdown ? (p.isHtml ? {html: text} : {markdown: text}) : {}),
      ...(p.tags ? {tags: p.tags} : {}),
    };
    let page = await this.sendWrite(
      p,
      record,
      isNew ? 'POST' : 'PUT',
      isNew ? 'pages' : `pages/${p.page_id}`,
      body,
      signal,
    );
    let unplaced = false;
    if (isNew && uploads.length) {
      await this.uploadImages(p, page.id, record, signal);
      // La página ya existe: si este segundo paso falla se dice, pero no se da el alta por fallida (se repetiría).
      if (p.uploaded?.size)
        page = await this.api
          .send('PUT', `pages/${page.id}`, {markdown: placeUploads(p), changelog: 'Capturas'}, {signal})
          .catch(() => ((unplaced = true), page));
    }
    this.index?.upsertPage(page);
    // BookStack no ofrece «guardar solo si no ha cambiado»: si otra edición entró entre la comprobación y el guardado,
    // la revisión salta más de una. No se puede impedir, pero se detecta y se avisa.
    const overlap = !isNew && page.revision_count > p.revision + 1;
    this.undo.delete(page.id);
    if (p.previo && !overlap) {
      this.undo.set(page.id, {
        ...p.previo,
        owner: p.owner ?? null,
        credential: p.credential,
        isHtml: Boolean(p.isHtml),
        markdown: p.origMarkdown,
        cambio: p.cambio,
        revision: page.revision_count,
      });
      if (this.undo.size > 100) this.undo.delete(this.undo.keys().next().value);
    }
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
      ...uploadResult(p, unplaced),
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
