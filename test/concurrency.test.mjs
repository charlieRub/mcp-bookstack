// Leer y guardar a la vez: bloqueos por página, prioridad de las personas sobre el indexado, cupo de BookStack e índice.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {BookStackApi, RateLimitBudget, Limiter} from '../src/bookstack-api.mjs';
import {SectionIndex} from '../src/search-index.mjs';
import {createProposalStore} from '../src/proposal-store.mjs';
import {config, json, mockServer} from './helpers.mjs';

test('Bloqueos: la misma página espera su turno; páginas distintas van en paralelo', async () => {
  const {runExclusive: enTurno, queues: colas} = createProposalStore();
  let activas = 0,
    pico = 0;
  const enCurso = new Map();
  const escribir = (...claves) =>
    enTurno(claves, async () => {
      for (const k of claves) {
        assert.ok(!enCurso.get(k), `dos escrituras a la vez sobre ${k}`);
        enCurso.set(k, true);
      }
      pico = Math.max(pico, ++activas);
      await sleep(10);
      activas--;
      for (const k of claves) enCurso.delete(k);
    });
  await Promise.all(
    Array.from({length: 24}, (_, i) => escribir(`pagina:${i % 4}`, ...(i % 6 === 0 ? ['libro:1'] : []))),
  );
  assert.ok(pico >= 3, `deben solaparse (pico ${pico})`);
  assert.equal(colas.size, 0, 'no quedan bloqueos retenidos');
});

test('Bloqueos: claves cruzadas no se interbloquean y un fallo libera el turno', async () => {
  const {runExclusive: enTurno, queues: colas} = createProposalStore(),
    orden = [];
  const r = await Promise.race([
    Promise.allSettled([
      enTurno(['a', 'b'], async () => {
        await sleep(5);
        orden.push(1);
        throw new Error('fallo');
      }),
      enTurno(['b', 'a'], async () => orden.push(2)),
      enTurno(['a'], async () => orden.push(3)),
    ]),
    sleep(1000, 'interbloqueo', {ref: false}),
  ]);
  assert.deepEqual(
    r.map(x => x.status),
    ['rejected', 'fulfilled', 'fulfilled'],
  );
  assert.deepEqual(orden, [1, 2, 3]);
  assert.equal(colas.size, 0);
});

test('Bloqueos: si se cancela esperando turno, responde al momento y no escribe', async () => {
  const {runExclusive: enTurno} = createProposalStore(),
    c = new AbortController();
  let escribio = false;
  const primera = enTurno(['p'], () => sleep(80));
  const segunda = enTurno(
    ['p'],
    async () => {
      escribio = true;
    },
    c.signal,
  );
  const t = performance.now();
  setTimeout(() => c.abort(), 5);
  await assert.rejects(segunda, {code: 'CANCELLED'});
  assert.ok(performance.now() - t < 60);
  await primera;
  await enTurno(['p'], async () => {});
  assert.equal(escribio, false);
});

test('Prioridad: el indexado deja siempre una plaza libre y cede el paso a las personas', async () => {
  const l = new Limiter(3, 10);
  let fondo = 0,
    picoFondo = 0;
  const orden = [];
  const indexado = Array.from({length: 12}, () =>
    l.run(
      async () => {
        picoFondo = Math.max(picoFondo, ++fondo);
        await sleep(15);
        fondo--;
        orden.push('fondo');
      },
      undefined,
      true,
    ),
  );
  const t = performance.now();
  await l.run(async () => orden.push('persona'));
  assert.ok(performance.now() - t < 10, 'la persona no espera al indexado');
  assert.equal(orden[0], 'persona');
  await Promise.all(indexado);
  assert.equal(picoFondo, 2);
  assert.equal(l.active, 0);
  assert.equal(l.activeBackground, 0);
});

test('Cupo: con menos de un tercio disponible, el indexado espera al minuto siguiente', () => {
  const c = new RateLimitBudget(),
    h = (limite, quedan, espera) =>
      new Headers({
        'x-ratelimit-limit': limite,
        'x-ratelimit-remaining': quedan,
        ...(espera ? {'retry-after': espera} : {}),
      });
  c.update(h('180', '100'), 200, 1000);
  assert.equal(c.pausedUntil, 0);
  c.update(h('180', '59'), 200, 1000);
  assert.equal(c.pausedUntil, 61000);
  c.update(h('180', '10'), 200, 5000);
  assert.equal(c.pausedUntil, 61000, 'la pausa no se alarga con cada consulta');
  c.update(h('180', '0', '70'), 429, 5000);
  assert.equal(c.pausedUntil, 75000);
  c.update(new Headers(), 200, 90000);
  assert.equal(c.pausedUntil, 75000, 'sin cabeceras no hay pausa');
});

test('Cupo: durante la pausa las personas siguen consultando', async () => {
  const m = await mockServer((req, res) => json(res, {id: 1}));
  const api = new BookStackApi(config(m.url));
  api.budget.pausedUntil = Date.now() + 1000;
  const t = performance.now();
  let tFondo;
  const fondo = api.get('pages/1', {}, {background: true}).then(() => {
    tFondo = performance.now() - t;
  });
  await api.get('pages/1');
  assert.equal(tFondo, undefined, 'la persona no espera a que acabe la pausa');
  await fondo;
  assert.ok(tFondo >= 990);
  await api.close();
  await m.close();
});

const pagina = (id, texto, rev = 1) => ({
  id,
  name: `Página ${id}`,
  book_id: 1,
  chapter_id: 0,
  updated_at: String(rev),
  markdown: `## Datos\n\n${texto}`,
});
test('Índice: lo guardado durante un refresco no se pierde ni se pisa con una lectura anterior', async () => {
  const paginas = new Map([[1, pagina(1, 'antiguo')]]);
  let alLeer = null;
  const api = {
    async get(ruta) {
      const id = Number(ruta.split('/')[1]);
      if (id) {
        const copia = {...paginas.get(id)};
        await alLeer?.();
        return copia;
      }
      return ruta === 'pages'
        ? {data: [...paginas.values()].map(({markdown, ...p}) => p), total: paginas.size}
        : {data: [], total: 0};
    },
  };
  const ix = new SectionIndex(api, {});
  await ix.refresh();
  paginas.set(1, pagina(1, 'intermedio', 2));
  alLeer = () => {
    // mientras el refresco lee la página 1, el asistente guarda la 1 y crea la 2
    alLeer = null;
    for (const p of [pagina(1, 'definitivo', 3), pagina(2, 'recienteuno', 1)]) {
      paginas.set(p.id, p);
      ix.upsertPage(p);
    }
    ix.upsertChapter({id: 9, name: 'Nuevo', book_id: 1});
  };
  await ix.refresh();
  assert.match(ix.pages.get(1).chunks[0].body, /definitivo/);
  assert.ok(ix.pages.has(2), 'la página nueva sigue en el índice');
  assert.ok(ix.postings.has('definitiv') || [...ix.postings.keys()].some(k => k.startsWith('definitiv')));
});

test('Índice: lo guardado durante el primer indexado aparece al terminar', async () => {
  const paginas = new Map([[1, pagina(1, 'uno')]]);
  let hecho = false;
  const api = {
    async get(ruta) {
      if (ruta === 'pages/1' && !hecho) {
        hecho = true;
        ix.upsertPage(pagina(2, 'creada'));
      }
      return ruta === 'pages/1'
        ? paginas.get(1)
        : ruta === 'pages'
          ? {data: [...paginas.values()], total: 1}
          : {data: [], total: 0};
    },
  };
  const ix = new SectionIndex(api, {});
  await ix.refresh();
  assert.deepEqual([...ix.pages.keys()].sort(), [1, 2]);
  assert.equal(ix.allChunks.length, 2);
});

test('Búsquedas sin cobertura: se cuentan por conversación y una con cobertura reinicia la cuenta', async () => {
  const {countMisses} = await import('../src/proposal-store.mjs');
  const m = new Map();
  assert.equal(countMisses(m, 'ana|c1', true), 1);
  assert.equal(countMisses(m, 'ana|c1', true), 2);
  assert.equal(countMisses(m, 'ana|c2', true), 1, 'otro chat lleva su propia cuenta');
  assert.equal(countMisses(m, 'ana|c1', true), 3);
  assert.equal(countMisses(m, 'ana|c1', false), 0);
  assert.equal(countMisses(m, 'ana|c1', true), 1);
  for (let i = 0; i < 5; i++) countMisses(m, `p|${i}`, true, 3);
  assert.ok(m.size <= 3, 'la memoria está acotada');
});
