/**
 * Estructura de la wiki (estantes, libros, capítulos) y alcance de escritura del asistente.
 *
 * Da datos, no decisiones: el árbol completo con lo que se puede editar y, si hay un tema, dónde están las páginas
 * parecidas. Dónde va algo nuevo lo decide el modelo con eso y lo confirma la persona.
 */
import {AppError, aborted} from './errors.mjs';
import {cut, fold, sanitizeForModel} from './text.mjs';

const TTL_MS = 60_000; // la estructura cambia poco; un minuto evita repetir decenas de llamadas por conversación
const LOAD_TIMEOUT_MS = 60_000;
const MAX_MAP_CHARS = 16_000; // por encima, el mapa se resume y despliega solo lo pertinente
const MAX_TITLES = 30; // títulos de página por capítulo en los libros desplegados con detalle
const PAGE = 500;
const MAX_ITEMS = 5000;
const MAX_SHELVES = 200;
const PARALLEL = 4;
const short = (s, n) => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(t).length > n ? cut(t, n - 1) + '…' : t;
};
/** Espera una promesa compartida, pero deja de esperar (sin cancelarla para los demás) si se aborta esta petición. */
export const waitFor = (promise, signal) =>
  signal
    ? new Promise((resolve, reject) => {
        aborted(signal);
        const stop = () => reject(signal.reason ?? new AppError('CANCELLED', 'Petición cancelada.'));
        signal.addEventListener('abort', stop, {once: true});
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      })
    : promise;

export class WikiStructure {
  /** tree: lo ya leído. Se comparte entre las peticiones de una misma cuenta de BookStack, nunca entre cuentas. */
  constructor(api, config, index = null, tree = {cache: null, loading: null, generation: 0}) {
    Object.assign(this, {api, config, index, tree});
  }

  /** Tras crear un estante, libro o capítulo: lo que se esté cargando ya no vale y la próxima consulta relee. */
  invalidate() {
    this.tree.generation++;
    this.tree.cache = null;
    this.tree.loading = null;
  }

  async listAll(path, signal) {
    const out = [];
    let total = 0;
    for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
      const r = await this.api.get(path, {count: PAGE, offset}, {signal});
      const data = r?.data ?? [];
      out.push(...data);
      total = r?.total ?? out.length;
      if (data.length < PAGE || out.length >= total) break;
    }
    return {items: out, truncated: total > out.length};
  }

  /**
   * Estantes (con sus libros), libros y capítulos. Una carga compartida a la vez, con su propio plazo: si quien la
   * empezó cancela, los demás no pierden la suya. Una carga con errores no se guarda en caché.
   */
  async load(signal) {
    const {tree} = this;
    if (tree.cache && Date.now() - tree.cache.at < TTL_MS) return tree.cache;
    if (!tree.loading) {
      const gen = tree.generation;
      const own = AbortSignal.timeout(LOAD_TIMEOUT_MS);
      const p = (async () => {
        const [shelfList, books, chapters] = await Promise.all(
          ['shelves', 'books', 'chapters'].map(x => this.listAll(x, own)),
        );
        const shelves = [];
        const todo = shelfList.items.slice(0, MAX_SHELVES);
        for (let i = 0; i < todo.length; i += PARALLEL) {
          const details = await Promise.all(
            todo.slice(i, i + PARALLEL).map(s => this.api.get(`shelves/${s.id}`, {}, {signal: own}).catch(() => null)),
          );
          for (const [j, d] of details.entries()) {
            const s = todo[i + j];
            shelves.push({
              id: s.id,
              name: s.name,
              description: s.description ?? '',
              books: (d?.books ?? []).map(b => b.id),
              ...(d ? {} : {error: true}),
            });
          }
        }
        const data = {
          at: Date.now(),
          shelves,
          books: books.items,
          chapters: chapters.items,
          truncated: shelfList.items.length > MAX_SHELVES || books.truncated || chapters.truncated,
        };
        if (gen === tree.generation && !shelves.some(s => s.error)) tree.cache = data;
        return data;
      })();
      tree.loading = p;
      p.finally(() => {
        if (tree.loading === p) tree.loading = null;
      }).catch(() => {});
    }
    return waitFor(tree.loading, signal);
  }

  /**
   * Dónde puede escribir el asistente. all: lo que permita el usuario de BookStack (BOOKSTACK_WRITE_ALL); si no, los
   * libros de BOOKSTACK_WRITE_BOOKS y los de los estantes de BOOKSTACK_WRITE_SHELVES. fresh: los estantes se leen en
   * el acto (al aplicar un cambio), no de la caché; si uno no se puede leer, falla en vez de encoger el alcance.
   */
  async scope(signal, {fresh = false} = {}) {
    const {write_enabled, write_all, write_books = [], write_shelves = []} = this.config;
    if (!write_enabled) return {all: false, books: new Set(), shelves: new Set()};
    if (write_all) return {all: true, books: new Set(), shelves: new Set()};
    const books = new Set(write_books);
    const shelves = new Set(write_shelves);
    if (!shelves.size) return {all: false, books, shelves};
    if (fresh) {
      for (const id of shelves) {
        const s = await this.api.get(`shelves/${id}`, {}, {signal}).catch(e => {
          // Un estante que esta persona no ve no le da ningún libro; los demás siguen valiendo.
          if (this.api.personal && e?.code === 'NOT_FOUND') return {};
          throw e;
        });
        for (const b of s.books ?? []) books.add(b.id);
      }
    } else {
      for (const s of (await this.load(signal)).shelves) {
        if (!shelves.has(s.id)) continue;
        if (s.error)
          throw new AppError(
            'UPSTREAM_UNAVAILABLE',
            `No se ha podido leer el estante ${s.id}. Prueba de nuevo en un momento.`,
          );
        s.books.forEach(b => books.add(b));
      }
    }
    return {all: false, books, shelves};
  }

  async canWriteBook(bookId, signal, opts) {
    const s = await this.scope(signal, opts);
    return s.all || s.books.has(bookId);
  }

  async canWriteShelf(shelfId, signal) {
    const s = await this.scope(signal);
    return s.all || s.shelves.has(shelfId);
  }

  /**
   * Mapa para el modelo: estantes → libros → capítulos, con recuentos y lo editable. Con topic añade «relacionado»
   * (dónde están las páginas parecidas) y los títulos de las páginas de esos libros; con book_id, los de ese libro;
   * con shelf_id, despliega ese estante. Si no cabe en MAX_MAP_CHARS, se resume a lo pertinente.
   */
  async map({topic, book_id, shelf_id} = {}, signal) {
    const [data, sc] = await Promise.all([this.load(signal), this.scope(signal)]);
    const related = topic ? await this.related(topic, data, signal) : null;
    const pages = this.pagesByBook();
    const full = this.buildMap(data, sc, pages, {related, book_id, shelf_id, compact: false});
    const out =
      JSON.stringify(full).length <= MAX_MAP_CHARS
        ? full
        : this.buildMap(data, sc, pages, {related, book_id, shelf_id, compact: true});
    if (related) out.relacionado = related;
    if (related?.length)
      out.nota_relacionado = 'Son las páginas que más se parecen, no todas las que hablan del tema: para eso, search.';
    if (topic && !related.length)
      out.nota_relacionado = pages
        ? 'No hay páginas parecidas al tema: puede que sea un tema nuevo en la wiki.'
        : `${this.indexState()}: no se pueden buscar páginas parecidas aquí; usa search.`;
    return out;
  }

  buildMap({shelves, books, chapters, truncated}, sc, pages, {related, book_id, shelf_id, compact}) {
    const writing = this.config.write_enabled;
    const byId = new Map(books.map(b => [b.id, b]));
    const chaptersOf = new Map();
    for (const c of chapters) (chaptersOf.get(c.book_id) ?? chaptersOf.set(c.book_id, []).get(c.book_id)).push(c);
    // Con detalle (títulos de sus páginas): el libro pedido y los tres primeros con páginas parecidas.
    const wanted = new Set([book_id, ...(related ?? []).map(x => x.libro.id)].filter(Boolean));
    const detail = new Set([...wanted].slice(0, 4));
    const focusShelves = new Set([shelf_id, ...shelves.filter(s => s.books.some(b => detail.has(b))).map(s => s.id)]);
    // Títulos de un capítulo (o sueltos): si no caben todos, la lista lo dice y dice cómo verlos.
    const titles = (list, filter) =>
      list.length > MAX_TITLES
        ? [...list.slice(0, MAX_TITLES), `… y ${list.length - MAX_TITLES} más: list_content con kind=pages y ${filter}`]
        : list;
    const bookNode = b => {
      const own = chaptersOf.get(b.id) ?? [];
      const info = pages?.get(b.id);
      const withTitles = detail.has(b.id) && info;
      return {
        id: b.id,
        nombre: b.name,
        ...(b.description && !compact ? {descripcion: short(sanitizeForModel(b.description), 140)} : {}),
        ...(writing ? {editable: sc.all || sc.books.has(b.id)} : {}),
        ...(!compact || detail.has(b.id)
          ? {
              capitulos: own.map(c => ({
                id: c.id,
                nombre: c.name,
                ...(c.description && withTitles ? {descripcion: short(sanitizeForModel(c.description), 140)} : {}),
                ...(info ? {paginas: info.get(c.id)?.length ?? 0} : {}),
                ...(withTitles ? {titulos: titles(info.get(c.id) ?? [], `chapter_id=${c.id}`)} : {}),
              })),
            }
          : {num_capitulos: own.length}),
        ...(info ? {paginas_sin_capitulo: info.get(0)?.length ?? 0} : {}),
        ...(withTitles && info.get(0)?.length ? {titulos_sin_capitulo: titles(info.get(0), `book_id=${b.id}`)} : {}),
      };
    };
    const shelved = new Set(shelves.flatMap(s => s.books));
    const loose = books.filter(b => !shelved.has(b.id));
    return {
      estantes: shelves.map(s => {
        const list = s.books.map(id => byId.get(id)).filter(Boolean);
        return {
          id: s.id,
          nombre: s.name,
          ...(s.description && !compact ? {descripcion: short(sanitizeForModel(s.description), 140)} : {}),
          ...(writing ? {se_pueden_crear_libros: sc.all || sc.shelves.has(s.id)} : {}),
          ...(s.error ? {aviso: 'No se han podido leer sus libros.'} : {}),
          ...(!compact || focusShelves.has(s.id) ? {libros: list.map(bookNode)} : {num_libros: list.length}),
        };
      }),
      ...(loose.length
        ? {
            libros_sin_estante: (compact ? loose.filter(b => detail.has(b.id)) : loose).map(bookNode),
            ...(compact ? {num_libros_sin_estante: loose.length} : {}),
          }
        : {}),
      ...(compact
        ? {
            resumido:
              'La wiki es grande: solo se despliegan los estantes y libros relacionados con topic, book_id o shelf_id. Para ver otra parte, repite con shelf_id (los libros de un estante) o book_id (los capítulos y páginas de un libro); la lista completa de libros, también los que no están en un estante, la da list_content con kind=books.',
          }
        : {}),
      ...(truncated
        ? {
            aviso:
              'La wiki es muy grande: el mapa no incluye todos los estantes, libros o capítulos. list_content los da todos, paginados.',
          }
        : {}),
      ...(pages ? {} : {nota: `${this.indexState()}: faltan los recuentos de páginas.`}),
      ...(writing
        ? {
            alcance_escritura: sc.all
              ? 'Cualquier libro que permitan los permisos de BookStack; se pueden crear estantes, libros y capítulos.'
              : 'Solo los libros con editable=true; libros nuevos solo en estantes con se_pueden_crear_libros=true.',
          }
        : {}),
    };
  }

  /** Por qué no hay índice: desactivado, demasiado grande o arrancando. */
  indexState() {
    if (!this.index)
      return this.api.personal
        ? 'El índice por secciones no está disponible para esta cuenta'
        : 'El índice por secciones está desactivado';
    return this.index.tooLarge
      ? 'La wiki supera el tamaño del índice por secciones'
      : 'El índice todavía se está cargando';
  }

  /** Títulos de las páginas indexadas, por libro y capítulo (0 = sin capítulo). Null si el índice no está listo. */
  pagesByBook() {
    const ix = this.index;
    if (!ix?.ready) return null;
    const out = new Map();
    for (const p of ix.pages.values()) {
      const book = out.get(p.book_id) ?? out.set(p.book_id, new Map()).get(p.book_id);
      const key = p.chapter_id ?? 0;
      (book.get(key) ?? book.set(key, []).get(key)).push(p.name);
    }
    return out;
  }

  /** Dónde están las páginas parecidas al tema (búsqueda del índice), agrupadas por libro y capítulo, en su orden. */
  async related(topic, {shelves, books, chapters}, signal) {
    if (!this.index?.ready) return [];
    const r = await this.index.search(topic, {limit: 12, signal});
    const bookName = new Map(books.map(b => [b.id, b.name]));
    const chapterName = new Map(chapters.map(c => [c.id, c.name]));
    const shelfOf = new Map();
    for (const s of shelves) for (const b of s.books) if (!shelfOf.has(b)) shelfOf.set(b, s.name);
    const spots = new Map();
    for (const x of r.results ?? []) {
      const p = x.p;
      const key = `${p.book_id}:${p.chapter_id ?? 0}`;
      if (!spots.has(key))
        spots.set(key, {
          ...(shelfOf.has(p.book_id) ? {estante: shelfOf.get(p.book_id)} : {}),
          libro: {id: p.book_id, nombre: bookName.get(p.book_id) ?? p.book},
          ...(p.chapter_id ? {capitulo: {id: p.chapter_id, nombre: chapterName.get(p.chapter_id) ?? p.chapter}} : {}),
          paginas_parecidas: [],
        });
      const list = spots.get(key).paginas_parecidas;
      if (list.length < 3 && !list.some(y => y.id === x.id)) list.push({id: x.id, nombre: p.name});
    }
    return [...spots.values()].slice(0, 5);
  }

  /** Estante por ID o por nombre exacto (sin mayúsculas ni tildes). Parecidos no valen: eso lo decide el modelo. */
  async findShelf({shelf_id, shelf_name}, signal) {
    const {shelves} = await this.load(signal);
    if (shelf_id) {
      const hit = shelves.find(s => s.id === shelf_id);
      if (hit) return hit;
      // Puede estar fuera de los primeros MAX_SHELVES o ser muy reciente: se pregunta a BookStack.
      const d = await this.api.get(`shelves/${shelf_id}`, {}, {signal}).catch(e => {
        if (e?.code === 'NOT_FOUND' || e?.code === 'ACCESS_DENIED') return null;
        throw e;
      });
      return d ? {id: d.id, name: d.name, books: (d.books ?? []).map(b => b.id)} : null;
    }
    const w = fold(String(shelf_name ?? '').trim());
    if (!w) return null;
    const exact = shelves.filter(s => fold(s.name) === w);
    if (exact.length > 1)
      throw new AppError(
        'INVALID',
        `Hay varios estantes llamados «${shelf_name}»: ${exact.map(s => `${s.id}`).join(', ')}. Usa shelf_id.`,
      );
    return exact[0] ?? null;
  }
}
