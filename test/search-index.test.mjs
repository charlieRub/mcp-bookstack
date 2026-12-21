import test from 'node:test';
import assert from 'node:assert/strict';
import {SectionIndex, isTypoOf, sectionsOf, tokens} from '../src/search-index.mjs';

// Convierte las respuestas simuladas {ok, status, json} en Response reales, como las de fetch.
const asResponse =
  f =>
  async (...args) => {
    const r = await f(...args);
    return new Response(JSON.stringify(await r.json()), {status: r.status ?? (r.ok ? 200 : 500)});
  };

const PAGES = {
  1: {
    id: 1,
    name: 'DHCP: ámbitos y reservas',
    book_id: 9,
    updated_at: 'a',
    markdown:
      '# DHCP\n\n## Crear una reserva\n\n```powershell\nAdd-DhcpServerv4Reservation -ComputerName DC-01 -IPAddress 10.0.160.150 -Description "Impresora de recepción"\n```\n\n## Ver concesiones\n\nGet-DhcpServerv4Lease',
  },
  2: {
    id: 2,
    name: 'Impresoras: procedimiento',
    book_id: 9,
    updated_at: 'a',
    markdown: '# Impresoras\n\nComprueba el estado inicial y anota la hora.',
  },
  3: {
    id: 3,
    name: 'Copias con Veeam',
    book_id: 5,
    updated_at: 'a',
    markdown:
      '# Veeam\n\n## Trabajos\n\n| JOB-SQL | SQL-01 | Diario 00:30 | 30 |\n\n' +
      'Retención y verificación de las copias. '.repeat(20),
  },
};
const fakeApi = (pages = PAGES) => ({
  calls: 0,
  get: async function (path) {
    this.calls++;
    if (path === 'books' || path === 'chapters') return {data: [], total: 0};
    if (path === 'pages')
      return {data: Object.values(pages).map(({markdown, ...p}) => p), total: Object.keys(pages).length};
    const p = pages[path.split('/')[1]];
    if (!p) throw new Error('404');
    return p;
  },
});
const cfg = {index_refresh_s: 300};

test('Índice: trocea por secciones y respeta los bloques de código', () => {
  const s = sectionsOf(PAGES[1]);
  assert.deepEqual(
    s.map(x => x.head),
    ['Crear una reserva', 'Ver concesiones'],
  );
  assert.match(s[0].body, /Add-DhcpServerv4Reservation/);
  assert.deepEqual(tokens('reservar'), tokens('reserva'), 'raíz común en español');
});

test('Índice: encuentra la sección aunque la pregunta no use las mismas palabras', async () => {
  const ix = new SectionIndex(fakeApi(), cfg);
  await ix.refresh();
  const r = await ix.search('resérvame la IP para una impresora');
  assert.equal(r.results[0].id, 1);
  assert.equal(r.results[0].c.head, 'Crear una reserva');
  const b = await ix.search('¿a qué hora corre el backup del SQL?');
  assert.equal(b.results[0].id, 3, 'sinónimo backup ~ copia y JOB-SQL');
  assert.equal(
    (await ix.search('reserva', {book_id: 5})).results.every(x => x.p.book_id === 5),
    true,
  );
});

test('Índice: el refresco quita páginas borradas o que dejan de ser visibles y no relee las que no cambian', async () => {
  const pages = {...PAGES};
  const api = fakeApi(pages);
  const ix = new SectionIndex(api, cfg);
  await ix.refresh();
  const before = api.calls;
  delete pages[3];
  await ix.refresh();
  assert.equal(api.calls - before, 3, 'solo los listados (páginas, libros y capítulos): ninguna página se relee');
  assert.equal(ix.pages.has(3), false);
  assert.equal((await ix.search('JOB-SQL')).results.length, 0);
});

test('Índice: con embeddings, la búsqueda combina léxico y semántica', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = asResponse(async (url, o) => {
    const {input} = JSON.parse(o.body);
    return {
      ok: true,
      json: async () => ({embeddings: input.map(t => (/impresora|reserva/i.test(t) ? [1, 0] : [0, 1]))}),
    };
  });
  try {
    const ix = new SectionIndex(fakeApi(), {
      ...cfg,
      thin_page_penalty: 1,
      embed_url: 'http://ollama:11434/api/embed',
      embed_model: 'x',
    });
    await ix.refresh();
    const r = await ix.search('impresora nueva');
    assert.equal(r.semantic, true);
    assert.equal(r.results[0].id, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Índice: si Ollama no responde, funciona con búsqueda léxica y lo registra', async () => {
  const realFetch = globalThis.fetch;
  const logs = [];
  globalThis.fetch = asResponse(async () => {
    throw new Error('ECONNREFUSED');
  });
  try {
    const ix = new SectionIndex(fakeApi(), {...cfg, embed_url: 'http://ollama:11434/api/embed', embed_model: 'x'}, e =>
      logs.push(e.event),
    );
    await ix.refresh();
    assert.equal(ix.ready, true);
    const r = await ix.search('reserva impresora');
    assert.equal(r.semantic, false);
    assert.equal(r.results[0].id, 1);
    assert.ok(logs.includes('index_embed_error'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Índice: mientras se calculan los embeddings, la búsqueda responde ya con el índice léxico', async () => {
  const realFetch = globalThis.fetch;
  let release;
  const gate = new Promise(r => {
    release = r;
  });
  globalThis.fetch = asResponse(async (url, o) => {
    const b = JSON.parse(o.body);
    await gate;
    return {ok: true, json: async () => ({embeddings: b.input.map(() => [1, 0])})};
  });
  try {
    const ix = new SectionIndex(fakeApi(), {
      ...cfg,
      embed_url: 'http://ollama:11434/api/embed',
      embed_model: 'x',
    }).start();
    const r = await ix.search('reserva impresora'); // no espera a los embeddings
    assert.equal(r.semantic, false);
    assert.equal(r.results[0].id, 1);
    release();
    await ix.building;
    assert.equal(ix.semanticReady, true);
    ix.stop();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Caché de vectores: un reinicio no recalcula, un cambio solo recalcula su sección, sin texto en disco', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-'));
  const file = path.join(dir, 'vectores.json');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = asResponse(async (url, o) => {
    const b = JSON.parse(o.body);
    calls += b.input.length;
    return {ok: true, json: async () => ({data: b.input.map((t, i) => ({index: i, embedding: [t.length, 1]}))})};
  });
  try {
    const conf = {...cfg, embed_url: 'http://embeddings:8080/v1/embeddings', embed_model: 'm', embed_cache_file: file};
    const pages = {...PAGES};
    await new SectionIndex(fakeApi(pages), conf).refresh();
    const first = calls;
    assert.ok(first > 0);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'permisos 600');
    assert.doesNotMatch(
      fs.readFileSync(file, 'utf8'),
      /Add-DhcpServerv4Reservation|JOB-SQL/,
      'sin texto de la documentación',
    );
    const ix2 = new SectionIndex(fakeApi(pages), conf);
    await ix2.refresh();
    assert.equal(calls, first, 'reinicio: todo sale de la caché');
    assert.equal(ix2.semanticReady, true);
    pages[3] = {
      ...PAGES[3],
      updated_at: 'b',
      markdown: '# Veeam\n\n## Trabajos\n\n| JOB-SQL | SQL-01 | Diario 01:30 | 30 |',
    };
    await ix2.refresh();
    assert.equal(calls, first + 1, 'solo la sección cambiada');
    await new SectionIndex(fakeApi(pages), {...conf, embed_model: 'otro'}).refresh();
    assert.ok(calls > first + 1, 'otro modelo: no reutiliza vectores incompatibles');
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, {recursive: true});
  }
});

test('Embeddings: si el modelo admite menos tokens que la sección, recorta en proporción y sigue', async () => {
  const realFetch = globalThis.fetch;
  const logs = [];
  let maxLen = 0;
  globalThis.fetch = asResponse(async (url, o) => {
    const b = JSON.parse(o.body);
    const big = b.input.find(t => t.length > 300);
    if (big)
      return {
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            type: 'exceed_context_size_error',
            message: 'input (40 tokens) is larger than the max context size (20 tokens)',
            n_prompt_tokens: 40,
            n_ctx: 20,
          },
        }),
      };
    maxLen = Math.max(maxLen, ...b.input.map(t => t.length));
    return {ok: true, json: async () => ({data: b.input.map((t, i) => ({index: i, embedding: [1, 0]}))})};
  });
  try {
    const ix = new SectionIndex(
      fakeApi(),
      {...cfg, embed_url: 'http://emb:8080/v1/embeddings', embed_model: 'corto'},
      e => logs.push(e.event),
    );
    await ix.refresh();
    assert.equal(ix.semanticReady, true);
    assert.ok(maxLen <= 300 && maxLen > 0);
    assert.ok(logs.includes('embed_recorte'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Reranker: reordena los candidatos; si falla, se mantiene el orden y se registra', async () => {
  const realFetch = globalThis.fetch;
  const logs = [];
  globalThis.fetch = asResponse(async (url, o) => {
    const b = JSON.parse(o.body);
    if (url.includes('rerank'))
      return {
        ok: true,
        json: async () => ({
          results: b.documents.map((d, i) => ({index: i, relevance_score: /Veeam/.test(d) ? 1 : 0})),
        }),
      };
    throw new Error('sin embeddings');
  });
  try {
    const ix = new SectionIndex(fakeApi(), {...cfg, rerank_url: 'http://rr:8080/v1/rerank'}, e => logs.push(e.event));
    await ix.refresh();
    const r = await ix.search('reserva impresora JOB-SQL');
    assert.equal(r.reranked, true);
    assert.equal(r.results[0].id, 3, 'el reranker manda');
    ix.config.rerank_url = 'http://caido:1/v1/rerank';
    globalThis.fetch = asResponse(async () => {
      throw new Error('ECONNREFUSED');
    });
    const r2 = await ix.search('reserva impresora');
    assert.equal(r2.reranked, false);
    assert.equal(r2.results[0].id, 1);
    assert.ok(logs.includes('rerank_error'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Contexto del libro: entra en la búsqueda léxica y en el texto que se vectoriza', async () => {
  const api = fakeApi();
  const get = api.get.bind(api);
  api.get = async (p, q) =>
    p === 'books'
      ? {
          data: [
            {id: 9, name: 'Sede Norte'},
            {id: 5, name: 'Sede Centro'},
          ],
          total: 2,
        }
      : get(p, q);
  const ix = new SectionIndex(api, {...cfg, index_book_context: true});
  await ix.refresh();
  assert.equal((await ix.search('copias sede centro')).results[0].id, 3);
  const x = ix.allChunks.find(y => y.id === 3);
  assert.match(ix.docText(x), /^Sede Centro › Copias con Veeam/);
});

test('Identificadores exactos: se extraen bien y refuerzan la sección que los contiene', async () => {
  const {extractIdentifiers} = await import('../src/search-index.mjs');
  assert.deepEqual(extractIdentifiers('¿qué IP tiene WEB-MAD-01 y el ticket CHG104512?'), ['web-mad-01', 'chg104512']);
  assert.deepEqual(extractIdentifiers('parcheo de Windows Server 2019 en la sede norte'), ['2019']);
  assert.deepEqual(extractIdentifiers('El cliente VPN da error -7200'), ['-7200']);
  assert.ok(extractIdentifiers('ping a 10.0.160.21').includes('10.0.160.21'));
  assert.deepEqual(extractIdentifiers('cómo desbloqueo una cuenta'), []);
  const ix = new SectionIndex(fakeApi(), {...cfg, exact_boost: 2});
  await ix.refresh();
  assert.equal((await ix.search('¿a qué hora corre JOB-SQL?')).results[0].id, 3);
});

test('Identificadores: los números cortos sueltos son datos de la persona y no refuerzan', async () => {
  const {extractIdentifiers} = await import('../src/search-index.mjs');
  assert.deepEqual(extractIdentifiers('migra la VM 105 a abpve3 sin pararla'), ['abpve3']);
  assert.deepEqual(extractIdentifiers('clona la plantilla para el vmid 230'), []);
  assert.deepEqual(extractIdentifiers('error -7200 en el puerto 10443'), ['-7200', '10443']);
});

test('Búsqueda: «exact» sin sintaxis de BookStack va al índice; con sintaxis y sin resultados, también', async () => {
  const {WikiService} = await import('../src/service.mjs');
  const api = fakeApi();
  const get = api.get.bind(api);
  api.get = async (p, q) => (p === 'search' ? {data: [], total: 0} : get(p, q));
  const ix = new SectionIndex(api, cfg);
  await ix.refresh();
  const svc = new WikiService(api, {public_url: 'http://w', base_url: 'http://w', search_match_pages: 0}, ix);
  const r1 = await svc.search({query: 'resérvame una IP para la impresora', mode: 'exact', kind: 'page', limit: 5});
  assert.equal(r1.results[0].id, 1);
  assert.match(r1.aviso, /sintaxis/);
  const r2 = await svc.search({query: '"Crear una reserva" [tipo:equipo]', mode: 'exact', kind: 'page', limit: 5});
  assert.match(r2.aviso, /no encontró nada/);
  assert.ok(r2.results.length > 0);
});

test('Iteración 2: sin «Registro de cambios», páginas pobres penalizadas y sección vecina para secciones cortas', async () => {
  const pages = {
    1: {
      id: 1,
      name: 'Ventanas de mantenimiento',
      book_id: 9,
      updated_at: 'a',
      markdown:
        '# V\n\n## Aprobación\n\nEl comité aprueba los cambios los lunes a las 10:00.\n\n## Registro de cambios\n\n| Fecha | Cambio |\n|---|---|\n| 2026 | cambios en el comité de cambios |',
    },
    2: {id: 2, name: 'Parcheo: procedimiento', book_id: 9, updated_at: 'a', markdown: '# P\n\nComprueba el estado.'},
    3: {
      id: 3,
      name: 'Restaurar objetos de AD',
      book_id: 9,
      updated_at: 'a',
      markdown:
        '# R\n\n## Recuperar una OU borrada\n\nRestaurar primero la OU.\n\n## Comando\n\nRestore-ADObject -Identity ou',
    },
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  assert.ok(!ix.allChunks.some(x => /Registro de cambios/.test(x.c.head)), '(a) sin registro de cambios');
  assert.equal(ix.pages.get(2).thin, true, '(b) página pobre marcada');
  const r = await ix.search('recuperar una OU borrada');
  assert.equal(r.results[0].c.head, 'Recuperar una OU borrada');
  assert.match(r.results[0].neighbor.body, /Restore-ADObject/, '(c) llega el comando de la sección vecina');
});

test('Cobertura v2: solo productos ausentes de TODA la documentación; nunca datos de la persona ni siglas', async () => {
  const {extractKeyTerms} = await import('../src/search-index.mjs');
  assert.deepEqual(extractKeyTerms('¿cómo doy de alta a un empleado en Salesforce?'), ['salesforce']);
  assert.deepEqual(
    extractKeyTerms('quiero montar la politica de aviso solo en los PCs de prueba'),
    [],
    'PCs no es un producto',
  );
  assert.deepEqual(
    extractKeyTerms('saca el hierro de SRV-APP-07 y WEB-MAD-03 a ./equipo-hoy.csv'),
    [],
    'datos de la persona',
  );
  assert.deepEqual(extractKeyTerms('migrar buzones de Exchange a Exchange Online'), ['exchange', 'online']);
  const ix = new SectionIndex(fakeApi(), cfg);
  await ix.refresh();
  assert.deepEqual(
    (await ix.search('reservar IP en Salesforce')).uncoveredTerms,
    ['salesforce'],
    'Salesforce no está en ninguna página',
  );
  assert.deepEqual((await ix.search('copias de Veeam en Salesforce')).uncoveredTerms, ['salesforce']);
  assert.deepEqual(
    (await ix.search('¿cómo se reserva en Veeam?')).uncoveredTerms,
    [],
    'Veeam sí aparece en la documentación',
  );
});

test('Índice: si BookStack no responde al arrancar, reintenta y mientras tanto avisa de que no está listo (nunca «0 resultados» en silencio)', async () => {
  const api = fakeApi();
  const get = api.get;
  let caidas = 2;
  api.get = async function (path) {
    if (path === 'pages' && caidas-- > 0) throw new Error('No se pudo contactar con BookStack');
    return get.call(this, path);
  };
  const logs = [];
  const ix = new SectionIndex(api, {...cfg, index_retry_ms: 20, index_wait_ms: 10}, e => logs.push(e)).start();
  try {
    const r = await ix.search('reserva impresora');
    assert.equal(r.notReady, true, 'quien llama debe usar el buscador de BookStack');
    for (let i = 0; i < 100 && !ix.ready; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(ix.ready, true, 'el índice se construye en cuanto BookStack responde');
    assert.equal(logs.filter(e => e.event === 'index_error').length, 2);
    assert.equal((await ix.search('Add-DhcpServerv4Reservation')).results[0].id, 1);
  } finally {
    ix.stop();
  }
});

test('Cada resultado lleva el nombre de su libro, para distinguir alternativas (PostgreSQL / SQL Server, Veeam / Proxmox)', async () => {
  const {WikiService} = await import('../src/service.mjs');
  const api = fakeApi();
  const get = api.get.bind(api);
  api.get = async (p, q) =>
    p === 'books'
      ? {
          data: [
            {id: 9, name: 'DNS y DHCP'},
            {id: 5, name: 'Copias de seguridad'},
          ],
          total: 2,
        }
      : get(p, q);
  const ix = new SectionIndex(api, {...cfg, index_book_context: true});
  await ix.refresh();
  const svc = new WikiService(api, {public_url: 'http://w', base_url: 'http://w', search_match_pages: 0}, ix);
  const r = await svc.search({query: 'reserva DHCP para la impresora', mode: 'assisted', kind: 'page', limit: 5});
  assert.equal(r.results[0].id, 1);
  assert.equal(r.results[0].libro, 'DNS y DHCP');
});

test('Extracto: una sección recortada siempre se avisa; section_chars cambia el tamaño', async () => {
  const {WikiService} = await import('../src/service.mjs');
  const pages = {
    1: {
      id: 1,
      name: 'Script de certificados',
      book_id: 9,
      updated_at: 'a',
      markdown: '# S\n\n## Script\n\n' + 'Paso del script de certificados. '.repeat(45) + 'certreq -retrieve final',
    },
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  const buscar = async extra =>
    (
      await new WikiService(fakeApi(pages), {public_url: 'http://w', base_url: 'http://w', ...extra}, ix).search({
        query: 'script de certificados',
      })
    ).results[0];
  const corta = await buscar({section_chars: 1200});
  assert.ok(!corta.texto.includes('-retrieve'));
  assert.match(corta.recortado, /read_page, id 1/);
  const larga = await buscar({});
  assert.match(larga.texto, /certreq -retrieve/);
  assert.equal(larga.recortado, undefined);
});

test('Seguridad índice: propaga AbortSignal, bloquea redirecciones y vacía memoria si el token es revocado (401/403)', async () => {
  const {AppError} = await import('../src/errors.mjs');
  const realFetch = globalThis.fetch;
  let seenInit;
  globalThis.fetch = asResponse(async (url, init) => {
    seenInit = init;
    await new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('ABORTED')), {once: true}));
  });
  try {
    const ix = new SectionIndex(fakeApi(), {...cfg});
    await ix.refresh();
    ix.config = {...ix.config, embed_url: 'http://emb:8080/v1/embeddings', embed_model: 'm'};
    for (const x of ix.allChunks) x.c.vec = new Float32Array([1, 0]);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(ix.search('impresora', {signal: ac.signal}), /ABORTED|CANCELLED/);
    assert.equal(seenInit.redirect, 'error');
  } finally {
    globalThis.fetch = realFetch;
  }

  // Revocación de token en refresh(): vacía el índice en memoria para no seguir sirviendo texto
  let revoked = false;
  const api = fakeApi();
  const origGet = api.get.bind(api);
  api.get = async (p, q) => {
    if (revoked) throw new AppError('UNAUTHENTICATED', 'Token revocado');
    return origGet(p, q);
  };
  const logs = [];
  const ix2 = new SectionIndex(api, cfg, e => logs.push(e.event));
  await ix2.refresh();
  assert.equal(ix2.pages.size, 3);
  revoked = true;
  await assert.rejects(ix2.refresh(), {code: 'UNAUTHENTICATED'});
  assert.equal(ix2.pages.size, 0);
  assert.equal(ix2.ready, false);
  assert.ok(logs.includes('index_revoked'));
});

test('BM25F sin embeddings: las secciones largas con código/pasos no pierden por sesgo de longitud frente a resúmenes cortos', async () => {
  const pages = {
    1: {
      id: 1,
      name: 'Bash: comprobación de systemd con aviso por correo',
      book_id: 9,
      chapter_id: 3,
      updated_at: 'a',
      markdown: [
        '## Objetivo',
        'Comprobar un servicio con systemd y enviar aviso por correo si falla.',
        '## Script completo',
        '```bash',
        '#!/usr/bin/env bash',
        'recipient=guardia@empresa.example',
        'systemctl is-active --quiet nginx || echo "Fallo systemd" | mail -s "Aviso" "$recipient"',
        '```',
        '## Marcha atrás',
        'Desactivar el cron.',
      ].join('\n\n'),
    },
  };
  const api = fakeApi(pages);
  const origGet = api.get.bind(api);
  api.get = async (p, q) =>
    p === 'books'
      ? {data: [{id: 9, name: 'Scripts Bash'}], total: 1}
      : p === 'chapters'
        ? {data: [{id: 3, name: 'Monitorización', book_id: 9}], total: 1}
        : origGet(p, q);
  const ix = new SectionIndex(api, {...cfg, index_book_context: true});
  await ix.refresh();
  const r = await ix.search('El bash que vigila systemd, ¿a qué dirección manda el aviso?');
  assert.equal(r.results[0].c.head, 'Script completo');
  assert.equal(r.results[0].p.chapter, 'Monitorización');
});

test('Índice: upsertPage y upsertChapter actualizan el índice en el acto sin esperar al refresco', async () => {
  const ix = new SectionIndex(fakeApi(), cfg);
  await ix.refresh();
  ix.upsertChapter({id: 77, name: 'Automatización Ansible', book_id: 9});
  ix.upsertPage({
    id: 99,
    name: 'Playbook de respaldo',
    book_id: 9,
    chapter_id: 77,
    updated_at: 'now',
    markdown: '## Uso\n\n`ansible-playbook backup.yml`',
  });
  const r = await ix.search('ansible-playbook backup');
  assert.equal(r.results[0].id, 99);
  assert.equal(r.results[0].p.chapter, 'Automatización Ansible');
});

test('Índice: un capítulo o página guardados durante el arranque no dan por listo un índice vacío', () => {
  const ix = new SectionIndex(fakeApi(), cfg);
  ix.upsertChapter({id: 1, name: 'c', book_id: 9});
  ix.upsertPage(PAGES[1]);
  assert.equal(ix.ready, false);
});

test('Índice: un fallo puntual conserva la versión anterior de la página y la relee después', async () => {
  const {AppError} = await import('../src/errors.mjs');
  const pages = {...PAGES};
  const api = fakeApi(pages);
  const get = api.get.bind(api);
  let fallo = false;
  api.get = async p => {
    if (fallo && p === 'pages/1') throw new AppError('TIMEOUT', 'x');
    return get(p);
  };
  const ix = new SectionIndex(api, cfg);
  await ix.refresh();
  pages[1] = {...PAGES[1], updated_at: 'b', markdown: '## Nueva\n\nTexto renovado'};
  fallo = true;
  await ix.refresh();
  assert.equal(ix.pages.get(1).chunks[0].head, 'Crear una reserva', 'sigue encontrándose');
  fallo = false;
  await ix.refresh();
  assert.equal(ix.pages.get(1).chunks[0].head, 'Nueva');
});

test('Índice: renombrar un libro o un capítulo actualiza sus páginas aunque estas no cambien', async () => {
  const libros = [{id: 9, name: 'Viejo'}],
    caps = [{id: 3, name: 'Cap A', book_id: 9}];
  const api = fakeApi({1: {...PAGES[1], chapter_id: 3}});
  const get = api.get.bind(api);
  api.get = async p => (p === 'books' ? {data: libros, total: 1} : p === 'chapters' ? {data: caps, total: 1} : get(p));
  const ix = new SectionIndex(api, cfg);
  await ix.refresh();
  libros[0] = {id: 9, name: 'Infraestructura'};
  caps[0] = {...caps[0], name: 'Direccionamiento'};
  await ix.refresh();
  assert.equal((await ix.search('infraestructura direccionamiento')).results[0]?.p.book, 'Infraestructura');
});

test('Índice: al filtrar por libro se buscan sus páginas, no solo las que entran en el top general', async () => {
  const pages = {};
  for (let i = 1; i <= 80; i++)
    pages[i] = {
      id: i,
      name: `Reserva DHCP ${i}`,
      book_id: 9,
      updated_at: 'a',
      markdown: '## Reserva DHCP\n\nreserva DHCP reserva',
    };
  pages[99] = {
    id: 99,
    name: 'Notas',
    book_id: 5,
    updated_at: 'a',
    markdown: '## Otros\n\nUna mención a la reserva entre otras muchas palabras sin relación.',
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  assert.deepEqual(
    (await ix.search('reserva DHCP', {book_id: 5})).results.map(x => x.id),
    [99],
  );
});

test('HTML: entidades decodificadas una sola vez y títulos como secciones', () => {
  assert.deepEqual(sectionsOf({html: '<h2 id="x">Uso</h2><pre>a &gt; b &amp;&amp; c &amp;lt;</pre>'}), [
    {head: 'Uso', body: '```\na > b && c &lt;\n```', parent: '', section: 1},
  ]);
});

// ---------------------------------------------------------------- Preguntas con varios temas
const VARIOS = {
  1: {
    id: 1,
    name: 'Alta de un usuario en el directorio activo',
    book_id: 1,
    updated_at: 'a',
    markdown:
      '## Paso 1. Crear la cuenta\n\nNew-ADUser con el usuario del técnico.\n\n## Paso 2. Grupos\n\nVPN-Usuarios',
  },
  2: {
    id: 2,
    name: 'Dar acceso por OpenVPN a un técnico',
    book_id: 2,
    updated_at: 'a',
    markdown:
      '## Paso 1. Claves\n\neasyrsa build-client-full en el portátil del técnico.\n\n## Paso 2. Aplicar\n\nsystemctl enable --now openvpn-server@server',
  },
  3: {
    id: 3,
    name: 'Inventario de switches',
    book_id: 3,
    updated_at: 'a',
    markdown:
      '# Inventario\n\n## SW-07 · Rack A\n\nIP 10.0.0.7\n\n### Reiniciar un puerto\n\nshutdown en SW-07\n\n' +
      '## SW-13 · Rack B\n\nIP 10.0.0.13\n\n### Reiniciar un puerto\n\nshutdown en SW-13',
  },
};

test('Varios temas: se avisa solo de la parte que no sale en ninguna página', async () => {
  const ix = new SectionIndex(fakeApi(VARIOS), cfg);
  await ix.refresh();
  const r = await ix.search(
    'dar acceso VPN OpenVPN a un técnico y además reiniciar la cola de impresión de su portátil',
  );
  assert.deepEqual(r.uncoveredTopics, ['reiniciar la cola de impresión de su portátil']);
  assert.ok(
    r.results.some(x => x.id === 2),
    'la parte documentada sí sale',
  );
  assert.deepEqual(
    (await ix.search('alta en el directorio activo, acceso VPN OpenVPN')).uncoveredTopics,
    [],
    'dos temas documentados: sin aviso',
  );
  assert.deepEqual(
    (await ix.search('reiniciar cola de impresión')).uncoveredTopics,
    ['reiniciar cola de impresión'],
    'búsqueda corta de un tema ausente',
  );
  assert.deepEqual(
    (await ix.search('generar las claves openvpn en el portátil')).uncoveredTopics,
    [],
    'búsqueda corta de un tema documentado',
  );
  assert.deepEqual(
    (await ix.search('cómo consulto un manual largo sin perder los pasos que quedan fuera del fragmento de impresión'))
      .uncoveredTopics,
    [],
    'una frase larga de un solo tema no se juzga por palabras sueltas',
  );
});

test('Secciones con el mismo nombre llevan su sección padre; el título de la página no cuenta como padre', () => {
  const s = sectionsOf(VARIOS[3]).map(x => [x.parent, x.head]);
  assert.deepEqual(s, [
    ['', 'SW-07 · Rack A'],
    ['SW-07 · Rack A', 'Reiniciar un puerto'],
    ['', 'SW-13 · Rack B'],
    ['SW-13 · Rack B', 'Reiniciar un puerto'],
  ]);
});

test('Los trozos de una sección larga salen unidos y en orden si caben juntos; si no, aparte', async () => {
  const largo = Array.from(
    {length: 6},
    (_, i) => `Paso ${i + 1}: comando-${i + 1} con su explicación. ` + 'texto '.repeat(60),
  );
  const pages = {
    1: {
      id: 1,
      name: 'Procedimiento largo',
      book_id: 1,
      updated_at: 'a',
      markdown: '## Procedimiento\n\n' + largo.join('\n\n'),
    },
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  assert.ok(ix.pages.get(1).chunks.length > 1, 'la sección se parte en trozos');
  const r = await ix.search('procedimiento comando');
  assert.ok(
    r.results.length > 1 && r.results.every(x => x.c.body.length <= ix.config.section_chars),
    'unidos pasarían del límite y se recortaría justo lo que se busca',
  );
  const amplio = new SectionIndex(fakeApi(pages), {...cfg, section_chars: 8000});
  await amplio.refresh();
  const [unico, ...resto] = (await amplio.search('procedimiento comando')).results;
  assert.equal(resto.length, 0);
  assert.ok(unico.c.body.indexOf('comando-1') < unico.c.body.indexOf('comando-6'));
});

test('Índice: si la wiki supera index_max_pages no se carga en memoria y se avisa', async () => {
  const events = [];
  const ix = new SectionIndex(fakeApi(), {...cfg, index_max_pages: 2}, e => events.push(e));
  await ix.refresh();
  assert.equal(ix.ready, false, 'las búsquedas usan el buscador de BookStack');
  assert.equal(ix.pages.size, 0);
  assert.ok(events.some(e => e.event === 'index_too_large'));
  assert.equal(ix.api.calls, 1, 'deja de listar en la primera página de resultados');
});

test('Índice: si no cabe en la memoria del proceso se vacía y se usa el buscador de BookStack, sin releer la wiki', async () => {
  const events = [];
  const pages = {};
  for (let id = 1; id <= 40; id++)
    pages[id] = {
      id,
      name: `Página ${id}`,
      book_id: 5,
      updated_at: 'a',
      markdown: `# Página ${id}\n\n${`palabra${id} servidor respaldo `.repeat(50)}`,
    };
  const api = fakeApi(pages);
  const ix = new SectionIndex(api, cfg, e => events.push(e));
  assert.ok(ix.heapBudget > 0 && Number.isFinite(ix.heapBudget));
  ix.heapBudget = 60_000;
  await ix.refresh();
  assert.equal(ix.ready, false);
  assert.equal(ix.tooLarge, true, 'la búsqueda y el mapa dicen que la wiki supera el índice');
  assert.equal(ix.pages.size, 0, 'libera lo que había cargado');
  const aviso = events.find(e => e.event === 'index_too_large');
  assert.match(aviso.message, /memoria/);
  assert.equal((await ix.search('servidor')).notReady, true);
  const leidas = api.calls;
  assert.ok(leidas < 30, 'se para en cuanto se pasa, sin leer la wiki entera');
  await ix.refresh();
  assert.equal(api.calls, leidas + 1, 'el siguiente refresco solo mira cuántas páginas hay');
  // Con menos páginas de las que cabían, vuelve a intentarlo.
  for (let id = 4; id <= 40; id++) delete pages[id];
  await ix.refresh();
  assert.equal(ix.ready, true);
  assert.equal(ix.tooLarge, false);
});

test('Embeddings: una respuesta enorme sin Content-Length se corta y la búsqueda sigue siendo léxica', async () => {
  const realFetch = globalThis.fetch;
  const logs = [];
  globalThis.fetch = async () => {
    const chunk = new TextEncoder().encode('['.padEnd(1 << 20, ' '));
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        if (sent++ > 64) c.close();
        else c.enqueue(chunk);
      },
    });
    return new Response(body, {status: 200});
  };
  try {
    const ix = new SectionIndex(fakeApi(), {...cfg, embed_url: 'http://emb:8080/v1/embeddings', embed_model: 'x'}, e =>
      logs.push(e.event),
    );
    await ix.refresh();
    assert.equal(ix.ready, true);
    assert.equal(ix.semanticReady, false);
    assert.ok(logs.includes('index_embed_error'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Página corta pero buena: si es la que mejor coincide sigue arriba; solo cede ante otras igual de buenas', async () => {
  const largo = 'Texto general de administración de sistemas Linux con muchos detalles. '.repeat(12);
  const pages = {
    1: {
      id: 1,
      name: 'Instalar el agente de Zabbix en Linux',
      book_id: 9,
      updated_at: 'a',
      markdown: '# Agente Zabbix\n\n1. `apt install zabbix-agent2`',
    },
    2: {
      id: 2,
      name: 'Servicios Linux',
      book_id: 9,
      updated_at: 'a',
      markdown: `# Servicios Linux\n\n## Diagnóstico\n\nAlta de servicios y agente de registros. ${largo}`,
    },
    3: {
      id: 3,
      name: 'Red Linux',
      book_id: 9,
      updated_at: 'a',
      markdown: `# Red Linux\n\n## DNS\n\nAlta de host en el DNS. ${largo}`,
    },
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  assert.equal(ix.pages.get(1).thin, true);
  const r = await ix.search('Zabbix alta de host agente Linux');
  assert.equal(r.results[0].id, 1, 'la página de Zabbix, aunque corta, va primera');
});

test('Búsqueda: título exacto, identificadores sin guion, erratas y sinónimos de varias palabras', async () => {
  const page = (id, name, markdown) => ({id, name, book_id: 1, updated_at: 'a', markdown});
  const relleno = 'Inventario de la VPN: la VPN y su inventario. '.repeat(12);
  const pages = Object.fromEntries(
    [
      page(1, 'Guía general', `# Guía\n\n${relleno}`),
      page(2, 'Inventario VPN', '# Inventario\n\nTabla de direcciones.'),
      page(3, 'Switches', '# Switches\n\n## SW-07\n\nPlanta 7.\n\n## SW-08\n\nPlanta 8.'),
      page(4, 'Actualizar Grafana', '# Actualizar\n\nEjecuta omd stop.'),
      page(5, 'Redes', '# Redes\n\nTeletrabajo con el cliente oficial.'),
    ].map(p => [p.id, p]),
  );
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  const first = async q => {
    const r = await ix.search(q);
    return [r.results[0]?.id, r.corrected.map(c => `${c.buscado}>${c.encontrado}`).join()];
  };
  assert.deepEqual(await first('inventario vpn'), [2, '']);
  assert.deepEqual(await first('sw07'), [3, 'sw07>sw-07']);
  assert.equal((await ix.search('sw07')).results[0].c.head, 'SW-07');
  assert.deepEqual(ix.pagesWith(['omd  stop', 'nada'], 1), [
    {id: 4, nombre: 'Actualizar Grafana', libro: '', textos: ['omd  stop']},
  ]);
  assert.deepEqual(ix.pagesWith(['omd stop'], 4), []);
  assert.deepEqual(await first('grafna'), [4, 'grafna>grafana']);
  assert.deepEqual(await first('trabajar desde casa'), [5, '']);
  assert.deepEqual((await ix.search('cómo se configura un Palo Alto')).uncoveredTerms, ['palo alto']);
  // Una palabra corta no se corrige: cambiaría de tema.
  assert.deepEqual(await first('redis'), [undefined, '']);
  for (const [a, b, ok] of [
    ['proxmox', 'prosmox', true],
    ['grfaana', 'grafana', true],
    ['grafana', 'grafanaa', true],
    ['grafana', 'gramna', false],
    ['fuente', 'puente', false],
  ])
    assert.equal(isTypoOf(a, b), ok, `${a}/${b}`);
});

test('Índice incremental: upsertPage y removePage producen resultados idénticos a rebuildPostings', async () => {
  const mk = (id, name, markdown) => ({
    id,
    book_id: 1,
    chapter_id: null,
    name,
    slug: `p${id}`,
    updated_at: '2026-01-01T00:00:00Z',
    markdown,
  });
  const initial = Object.fromEntries(
    [
      mk(1, 'Servicio Web', '# Servicio Web\n\n## Puertos\n\nPuerto 8080 en nodo-01.'),
      mk(2, 'Base de datos', '# Base de datos\n\n## Copias\n\nCopia diaria a las 02:00 en db-01.'),
      mk(3, 'Obsoleta', '# Obsoleta\n\n## Antiguo\n\nTexto retirado de prueba.'),
    ].map(p => [p.id, p]),
  );
  const inc = new SectionIndex(fakeApi(initial), cfg);
  await inc.refresh();
  inc.upsertPage(mk(2, 'Base de datos', '# Base de datos\n\n## Copias\n\nCopia diaria a las 04:00 en db-02.'));
  inc.upsertPage(mk(4, 'Balanceador', '# Balanceador\n\n## Reglas\n\nRedirige tráfico hacia nodo-01 y db-02.'));
  inc.removePage(3);

  const fresh = new SectionIndex(
    fakeApi({
      1: mk(1, 'Servicio Web', '# Servicio Web\n\n## Puertos\n\nPuerto 8080 en nodo-01.'),
      2: mk(2, 'Base de datos', '# Base de datos\n\n## Copias\n\nCopia diaria a las 04:00 en db-02.'),
      4: mk(4, 'Balanceador', '# Balanceador\n\n## Reglas\n\nRedirige tráfico hacia nodo-01 y db-02.'),
    }),
    cfg,
  );
  await fresh.refresh();

  assert.equal(inc.allChunks.length, fresh.allChunks.length);
  assert.equal(inc.avgPageLength, fresh.avgPageLength);
  assert.equal(inc.avgSectionLength, fresh.avgSectionLength);
  assert.equal(inc.postings.size, fresh.postings.size);
  assert.deepEqual(inc.pagesWith([], 1), []);
  const rInc = await inc.search('db-02 nodo-01');
  const rFresh = await fresh.search('db-02 nodo-01');
  assert.deepEqual(
    rInc.results.map(x => x.id),
    rFresh.results.map(x => x.id),
  );
  assert.equal((await inc.search('retirado antiguo')).results.length, 0);
});

test('Índice incremental: tras escrituras y borrados, el estado es el mismo que reconstruirlo entero (BM25, medias, identificadores)', async () => {
  const page = (id, name, markdown, extra = {}) => ({id, name, book_id: 1, updated_at: 'a', markdown, ...extra});
  const pages = {
    1: page(1, 'Switch central', '# Switch central\n\n## Puertos\n\nEl sw-07 enlaza con srv-001 por la VLAN 20.'),
    2: page(2, 'Servidor de ficheros', '# Ficheros\n\n## Cuotas\n\nCuotas en srv-001 y copias nocturnas.'),
    3: page(3, 'Retirada', '# Retirada\n\n## Antiguo\n\nEl sw.07 quedó fuera de servicio.'),
  };
  const ix = new SectionIndex(fakeApi(pages), cfg);
  await ix.refresh();
  ix.upsertPage(page(2, 'Servidor de ficheros', '# Ficheros\n\n## Cuotas\n\nCuotas en srv-002, sw_07 y copias.'));
  ix.upsertPage(page(4, 'Router', '# Router\n\n## Rutas\n\nRuta por defecto hacia sw-07 y srv-002.'));
  ix.removePage(3);
  ix.upsertPage(page(5, 'Borrador', '# Borrador\n\nTexto.', {draft: true}));
  // x.n solo fija el orden: la versión incremental deja huecos en la numeración y la reconstrucción no.
  const sec = x => `${x.id}/${x.c.position}`;
  const foto = async () => ({
    chunks: ix.allChunks.map(sec),
    avg: [ix.avgPageLength, ix.avgSectionLength],
    postings: [...ix.postings].map(([t, l]) => [t, l.map(sec)]).sort(),
    identifiers: [...ix.identifiers].sort(),
    vocabulary: [...ix.vocabulary].sort(),
    busquedas: await Promise.all(
      ['sw-07', 'sw.07', 'srv-002 cuotas', 'ruta por defecto', 'copias nocturnas'].map(async q =>
        (await ix.search(q)).results.map(x => [x.id, x.c.head, x.s]),
      ),
    ),
  });
  const incremental = await foto();
  ix.rebuildPostings();
  assert.deepEqual(incremental, await foto());
  assert.equal(ix.pages.has(3), false);
  assert.equal(ix.pages.has(5), false, 'los borradores no entran');
});
