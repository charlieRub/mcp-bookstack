import {Attachments} from './attachments.mjs';
import {AppError, aborted} from './errors.mjs';

/** Propuestas pendientes y anuladas. En los modos de red se comparte entre peticiones (cada una crea su servidor MCP). */
export function createProposalStore() {
  const queues = new Map(); // «pagina:5», «libro:7»… → última escritura encolada sobre ese elemento
  return {
    pending: new Map(),
    superseded: new Map(),
    /**
     * Una escritura a la vez por página, capítulo o libro; sobre elementos distintos van en paralelo y leer nunca espera.
     * Hace falta porque BookStack no permite «guardar solo si nadie ha cambiado la página»: entre comprobarlo y guardar,
     * otra escritura del asistente se colaría y se perdería. Todas las claves se piden de una vez, así que no hay interbloqueo.
     * Si la operación se cancela mientras espera, no se escribe.
     */
    runExclusive(keys, fn, signal) {
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new AppError('CANCELLED', 'Operación cancelada antes de escribir.'));
        signal?.addEventListener('abort', onAbort, {once: true});
        const grant = Promise.all(keys.map(k => queues.get(k)))
          .then(async () => {
            signal?.removeEventListener('abort', onAbort);
            aborted(signal);
            return fn();
          })
          .then(resolve, reject)
          .then(() => {
            for (const k of keys) if (queues.get(k) === grant) queues.delete(k);
          });
        for (const k of keys) queues.set(k, grant);
      });
    },
    queues,
    attachments: new Attachments(), // capturas adjuntas en el chat, pendientes de subir
    undo: new Map(), // página → cómo estaba antes del último cambio guardado por el asistente
    searchMisses: new Map(), // «persona|chat» → búsquedas seguidas sin cobertura (ver countMisses)
    correctionHints: new Map(), // «persona|chat|mensaje|página» → ya se le ha dicho que pierde la propuesta anterior
    attachmentHints: new Map(), // «persona|chat|mensaje» → ya se le ha dicho que use las capturas del chat
    proposalRepeats: new Map(), // «persona|mensaje|página» → propuestas seguidas para lo mismo
    seenResults: new Map(), // «persona|mensaje» → secciones ya enseñadas y búsquedas seguidas sin nada nuevo
    knownGaps: new Map(), // «persona|mensaje» → raíces de las partes de la pregunta ya comprobadas sin documentar
  };
}

/**
 * Cuenta las búsquedas seguidas de una conversación que no cubren la pregunta; una con cobertura pone el contador a 0.
 * Sirve para cortar el bucle de los modelos que siguen buscando sinónimos de algo que no está documentado.
 */
export function countMisses(misses, key, uncovered, max = 1000) {
  if (!uncovered) {
    misses.delete(key);
    return 0;
  }
  const n = (misses.get(key) ?? 0) + 1;
  misses.delete(key); // reinsertar la deja como la más reciente
  misses.set(key, n);
  if (misses.size > max) misses.delete(misses.keys().next().value);
  return n;
}

/** Misma persona y mismo chat; dos chats no se estorban. */
export const sameConversation = (a, b) =>
  (a.owner ?? null) === (b.owner ?? null) && (a.chat ?? null) === (b.chat ?? null);

/**
 * Sobre qué actúa una propuesta: una página, un capítulo o una página/capítulo nuevo con ese nombre.
 * Una propuesta nueva solo sustituye a la de la misma conversación sobre el mismo elemento (una corrección);
 * así un cambio que toca dos páginas deja las dos propuestas vivas y se confirman juntas.
 */
export const targetOf = p => {
  if (p.kind === 'update' || p.kind === 'delete_page') return `pagina:${p.page_id}`;
  if (p.kind === 'update_chapter') return `capitulo:${p.chapter_id}`;
  const prefix = p.kind === 'create_book' ? 'libro-nuevo:' : p.kind === 'create_shelf' ? 'estante-nuevo:' : '';
  return `nueva:${prefix}${String(p.name ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()}`;
};

/**
 * Qué bloquea cada propuesta. Crear bloquea el libro, para no duplicar nombres; crear un libro o un estante
 * bloquea la lista de libros o de estantes, y colocar un libro bloquea su estante (su lista se reescribe entera).
 */
export const lockKeysOf = p => {
  const newBook = p.kind === 'create_book' || Boolean(p.create_book_name);
  const newInBook = !newBook && p.kind !== 'create_shelf' && (p.kind.startsWith('create') || p.create_chapter_name);
  return [
    ...(p.page_id ? [`pagina:${p.page_id}`] : []),
    ...(p.kind === 'update_chapter' ? [`capitulo:${p.chapter_id}`] : []),
    ...(newInBook ? [`libro:${p.book_id}`] : []),
    // Todas las altas de libros comparten clave: así dos libros nuevos no reescriben a la vez la lista de un estante.
    ...(newBook ? ['libros'] : []),
    ...(p.kind === 'create_shelf' || p.create_shelf_name ? ['estantes'] : []),
  ];
};
