// Búsqueda para quien usa su propio token de BookStack.
//
// Filtrar los resultados del índice común no basta: qué palabras «no aparecen en ninguna página», las erratas corregidas, los
// recuentos o el orden también cuentan lo que hay en páginas ajenas. Por eso cada persona busca en una vista: un índice
// hecho solo con las páginas que BookStack le enseña a ella. Lo que no ve no está, y no hay nada que filtrar después.
//
// Las vistas comparten con el índice común el texto y los vectores de las secciones, y las comparten entre sí quienes ven
// exactamente lo mismo (los de un mismo rol).
import {createHash} from 'node:crypto';
import {auxiliaryFetch} from './bookstack-api.mjs';
import {SectionIndex, listAll} from './search-index.mjs';

const MAX_VIEWS = 16;
const VIEW_IDLE_MS = 15 * 60_000;
const REPORT_EVERY_MS = 60_000;
const VIEW_COST = 0.5; // memoria de una vista frente a la del índice común: las listas de raíces, sin el texto

/** Lo que ve un token en BookStack: páginas, y nombres de libros y capítulos. Null si hay más de max páginas. */
export async function loadVisibility(api, max, signal) {
  const [pages, books, chapters] = await Promise.all([
    listAll(api, 'pages', max, {signal}),
    listAll(api, 'books', Infinity, {signal}),
    listAll(api, 'chapters', Infinity, {signal}),
  ]);
  if (!pages) return null;
  const ids = pages
    .filter(p => !p.draft && !p.template)
    .map(p => p.id)
    .sort((a, b) => a - b);
  const byId = (a, b) => a[0] - b[0];
  const bookNames = books.map(b => [b.id, b.name]).sort(byId);
  const chapterNames = chapters.map(c => [c.id, c.name, c.book_id]).sort(byId);
  return {
    pages: ids,
    books: new Map(bookNames),
    chapters: new Map(chapterNames.map(([id, name, book_id]) => [id, {name, book_id}])),
    key: createHash('sha256')
      .update(JSON.stringify([ids, bookNames, chapterNames]))
      .digest('hex'),
  };
}

/** Índice con las páginas de una visibilidad. No lee de BookStack: copia del índice común las que cambian. */
class IndexView extends SectionIndex {
  constructor(shared, visibility) {
    super(null, shared.config, shared.log);
    Object.assign(this, {shared, visibility, books: visibility.books, chapters: visibility.chapters});
    this.sources = new Map(); // id → página del índice común de la que salió la copia
    for (const id of visibility.pages) this.copy(id);
    this.rebuildPostings();
    this.ready = true;
  }

  /** Copia una página del índice común si ha cambiado allí. Devuelve si había algo que hacer. */
  copy(id) {
    const source = this.shared.pages.get(id);
    if (this.sources.get(id) === source) return false;
    if (!source) {
      this.sources.delete(id);
      return this.pages.delete(id);
    }
    this.sources.set(id, source);
    const p = source.own ?? source; // sin el texto que BookStack pega de otras páginas
    const named = this.config.index_book_context;
    const book = named ? (this.books.get(p.book_id) ?? '') : '';
    this.pages.set(id, this.shared.copyPage(p, book, named ? this.chapterName(p.chapter_id) : ''));
    return true;
  }

  sync() {
    for (const id of this.visibility.pages) {
      const existed = this.pages.has(id);
      if (this.copy(id)) this.syncPage(id, existed);
    }
  }
}

export class IndexViews {
  views = new Map(); // clave de la visibilidad → {view, bytes, used}, de la menos a la más reciente
  reported = new Map(); // «evento|motivo» → cuándo se anotó por última vez

  constructor(shared) {
    this.shared = shared;
  }

  /** Anota por qué alguien no usa su vista al día: una vez por minuto y motivo, porque puede pasar en cada búsqueda. */
  report(event, motivo, details) {
    const key = `${event}|${motivo}`;
    const now = Date.now();
    if (now - (this.reported.get(key) ?? -Infinity) < REPORT_EVERY_MS) return;
    this.reported.set(key, now);
    this.shared.log({event, motivo, ...details});
  }

  /**
   * Vista al día para una visibilidad. Null si el índice común no sirve para esta persona y hay que usar el buscador de
   * BookStack: aún no está listo, no cabe otra vista en memoria, o le faltan páginas que ella sí ve (el token del índice no
   * llega a ellas): buscar sin esas páginas diría que no está documentado algo que sí lo está.
   */
  for(visibility) {
    const {shared, views} = this;
    const now = Date.now();
    for (const [key, v] of views) if (!shared.ready || now - v.used > VIEW_IDLE_MS) views.delete(key);
    if (!shared.ready) return null;
    if (!visibility) {
      this.report('user_view_degraded', 'demasiadas_paginas', {
        message: 'Una persona ve más páginas de las que admite BOOKSTACK_INDEX_MAX_PAGES: busca con BookStack.',
      });
      return null;
    }
    const missing = visibility.pages.filter(id => !shared.pages.has(id));
    const unread = new Set(shared.unread);
    const unseen = missing.filter(id => !unread.has(id)).length;
    if (unseen) {
      this.report('user_view_degraded', 'faltan_en_el_indice', {
        message:
          'Una persona ve páginas que no están en el índice (recién creadas, o el token común no llega a ellas): busca con BookStack.',
        paginas: unseen,
      });
      return null;
    }

    let entry = views.get(visibility.key);
    if (entry) {
      entry.view.sync();
      views.delete(visibility.key); // reinsertar la deja como la más reciente
    } else {
      entry = this.create(visibility);
      if (!entry) return null;
    }
    entry.used = now;
    entry.view.unread = missing;
    views.set(visibility.key, entry);
    return entry.view;
  }

  create(visibility) {
    const {shared, views} = this;
    const base = shared.memoryBytes();
    const bytes = base * VIEW_COST;
    const total = () => [...views.values()].reduce((n, v) => n + v.bytes, base + bytes);
    while (views.size && (views.size >= MAX_VIEWS || total() > shared.heapBudget))
      views.delete(views.keys().next().value);
    if (total() > shared.heapBudget) {
      this.report('user_view_degraded', 'memoria', {
        message:
          'La vista de una persona no cabe en la memoria del proceso: busca con BookStack. Para que use el índice, da más memoria (NODE_OPTIONS=--max-old-space-size y mem_limit).',
        paginas: visibility.pages.length,
        necesita_mb: Math.ceil((base + bytes) / 1048576),
        tope_mb: Math.floor(shared.heapBudget / 1048576),
      });
      return null;
    }
    const view = new IndexView(shared, visibility);
    view.auxFetch = shared.auxFetch ??= auxiliaryFetch(shared.config); // las mismas conexiones para los embeddings
    return {view, bytes};
  }
}
