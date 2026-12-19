import test from 'node:test';
import assert from 'node:assert/strict';
import {config} from './helpers.mjs';
import {WriteService, similarNames} from '../src/write.mjs';
import {WikiStructure} from '../src/structure.mjs';

/** Wiki de informática en memoria: estantes → libros → capítulos, con altas que se reflejan en las lecturas. */
function fakeWiki() {
  const w = {
    shelves: [
      {id: 1, name: 'Virtualización', books: [10, 11]},
      {id: 2, name: 'Redes', books: [20]},
      {id: 3, name: 'Sistemas operativos', books: []},
      {id: 4, name: 'Scripting', books: [40]},
      {id: 5, name: 'Monitorización', books: []},
    ],
    books: [
      {id: 10, name: 'VMware'},
      {id: 11, name: 'Proxmox'},
      {id: 20, name: 'Cisco'},
      {id: 40, name: 'Bash'},
    ],
    chapters: [
      {id: 200, name: 'VLANs', book_id: 20},
      {id: 201, name: 'Enrutamiento', book_id: 20},
      {id: 100, name: 'Instalación', book_id: 10},
      {id: 400, name: 'Bucles', book_id: 40},
    ],
    sent: [],
  };
  let next = 1000;
  w.get = async (path, params = {}) => {
    const one = path.match(/^(shelves|books|chapters)\/(\d+)$/);
    if (one) {
      const [, kind, id] = one;
      const x = w[kind].find(y => y.id === Number(id));
      if (!x) throw Object.assign(new Error('no'), {code: 'NOT_FOUND'});
      return kind === 'shelves' ? {...x, books: x.books.map(b => ({id: b}))} : x;
    }
    if (path === 'chapters' && params['filter[book_id]'])
      return {data: w.chapters.filter(c => c.book_id === params['filter[book_id]'])};
    if (['shelves', 'books', 'chapters'].includes(path)) {
      const data = w[path].map(({books: _b, ...x}) => x);
      return {data, total: data.length};
    }
    return {data: [], total: 0};
  };
  w.send = async (method, path, body) => {
    w.sent.push([method, path, body]);
    if (method === 'PUT' && path.startsWith('shelves/')) {
      w.shelves.find(s => s.id === Number(path.split('/')[1])).books = body.books;
      return {};
    }
    const id = next++;
    if (path === 'shelves') w.shelves.push({id, name: body.name, books: []});
    if (path === 'books') w.books.push({id, name: body.name});
    if (path === 'chapters') w.chapters.push({id, name: body.name, book_id: body.book_id});
    return {id, name: body.name, book_id: body.book_id, chapter_id: body.chapter_id, revision_count: 1};
  };
  return w;
}

const cfg = extra =>
  config('https://wiki.test', {write_enabled: true, write_books: [], write_author: 'Técnico', ...extra});
const writer = (wiki, extra) => {
  const c = cfg(extra);
  return new WriteService(wiki, c, () => {}, {structure: new WikiStructure(wiki, c)});
};

test('Mapa: estantes → libros → capítulos, con lo editable marcado', async () => {
  const wiki = fakeWiki();
  const c = cfg({write_shelves: [2]});
  const map = await new WikiStructure(wiki, c).map({});
  assert.deepEqual(
    map.estantes.map(s => [s.nombre, s.libros.map(b => b.nombre), s.se_pueden_crear_libros]),
    [
      ['Virtualización', ['VMware', 'Proxmox'], false],
      ['Redes', ['Cisco'], true],
      ['Sistemas operativos', [], false],
      ['Scripting', ['Bash'], false],
      ['Monitorización', [], false],
    ],
  );
  const cisco = map.estantes[1].libros[0];
  assert.equal(cisco.editable, true, 'los libros del estante permitido se pueden editar');
  assert.deepEqual(
    cisco.capitulos.map(x => x.nombre),
    ['VLANs', 'Enrutamiento'],
  );
  assert.equal(map.estantes[0].libros[0].editable, false);
  assert.equal(map.como_decidir, undefined, 'la guía va en la descripción de la herramienta, no en cada respuesta');
});

test('Nombres parecidos: avisa de solapes sin confundir temas distintos', () => {
  const items = [
    {id: 1, name: 'VLANs'},
    {id: 2, name: 'Enrutamiento'},
    {id: 3, name: 'Copias de seguridad'},
  ];
  assert.deepEqual(
    similarNames('Configuración de VLANs', items).map(x => x.id),
    [1],
  );
  assert.deepEqual(
    similarNames('Copias de seguridad diarias', items).map(x => x.id),
    [3],
  );
  assert.deepEqual(similarNames('Spanning Tree', items), []);
  assert.deepEqual(similarNames('vlans', items), [], 'el mismo nombre no es «parecido»: es duplicado');
});

test('Capítulo: no crea uno que ya existe, aunque cambien mayúsculas o tildes, y avisa de los parecidos', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_shelves: [2]});
  const same = await w.proposeNewPage({
    book_id: 20,
    chapter_name: 'vlans',
    create_chapter: true,
    name: 'VLAN de voz',
    markdown: 'texto',
  });
  assert.equal(same.nueva_pagina.capitulo, 'VLANs', 'reutiliza el capítulo existente');
  assert.equal(same.nueva_pagina.nuevo_capitulo, undefined);

  const near = await w.proposeNewPage({
    book_id: 20,
    chapter_name: 'Configuración de VLANs',
    create_chapter: true,
    name: 'Trunk entre switches',
    markdown: 'texto',
  });
  assert.equal(near.nueva_pagina.nuevo_capitulo, true);
  assert.match(near.aviso_capitulo, /200 «VLANs»/);

  await assert.rejects(w.proposeChapter({book_id: 20, name: 'Enrutamiento'}), {code: 'DUPLICATE'});
  assert.equal(wiki.sent.length, 0, 'proponer no escribe nada');
});

test('Libro nuevo con su página: se crea en el estante, se coloca sin quitar los demás y luego capítulo y página', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_shelves: [1]});
  const p = await w.proposeNewPage({
    book_name: 'Hyper-V',
    create_book: true,
    shelf_name: 'virtualizacion',
    chapter_name: 'Instalación',
    create_chapter: true,
    name: 'Instalar Hyper-V en Windows Server',
    markdown: '## Pasos\n\n1. Abrir el administrador del servidor.',
  });
  assert.deepEqual(p.nueva_pagina.libro, {nombre: 'Hyper-V', nuevo: true});
  assert.deepEqual(p.nueva_pagina.estante, {id: 1, nombre: 'Virtualización'});
  assert.match(
    await w.describeForConfirmation(p.change_id, null),
    /Página nueva «Instalar Hyper-V en Windows Server» en estante «Virtualización» › «Hyper-V» \(libro nuevo\) › «Instalación» \(capítulo nuevo\)/,
  );
  assert.equal(wiki.sent.length, 0);

  const r = await w.apply({change_id: p.change_id, confirmed: true});
  assert.equal(r.aplicado, true);
  assert.deepEqual(
    wiki.sent.map(([m, path]) => `${m} ${path}`),
    ['POST books', 'PUT shelves/1', 'POST chapters', 'POST pages'],
  );
  const newBook = wiki.books.find(b => b.name === 'Hyper-V').id;
  assert.deepEqual(wiki.shelves[0].books, [10, 11, newBook], 'VMware y Proxmox siguen en el estante');
  assert.equal(wiki.sent[2][2].book_id, newBook);
});

test('Libro: no se duplica, avisa de nombres parecidos y solo va a estantes permitidos', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_shelves: [2]});
  await assert.rejects(w.proposeBook({name: 'cisco', shelf_id: 2}), {code: 'DUPLICATE'});
  const p = await w.proposeBook({name: 'Cisco Meraki', shelf_id: 2});
  assert.match(p.aviso, /20 «Cisco»/);
  await assert.rejects(w.proposeBook({name: 'Ansible', shelf_name: 'Scripting'}), {code: 'WRITE_NOT_ALLOWED'});
  await assert.rejects(w.proposeBook({name: 'Zabbix', shelf_name: 'Observabilidad'}), {code: 'INVALID'});
  await assert.rejects(w.proposeShelf({name: 'Seguridad'}), {code: 'WRITE_NOT_ALLOWED'});
  await assert.rejects(
    w.proposeNewPage({book_id: 40, name: 'Bucles for', markdown: 'x'}),
    {code: 'WRITE_NOT_ALLOWED'},
    'Bash no está en un estante permitido',
  );
});

test('Con escritura total: estante nuevo y libro dentro en una sola propuesta', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_all: true});
  const p = await w.proposeBook({name: 'Zabbix', shelf_name: 'Observabilidad', create_shelf: true});
  assert.deepEqual(p.nuevo_libro.estante, {nombre: 'Observabilidad', nuevo: true});
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.deepEqual(
    wiki.sent.map(([m, path]) => `${m} ${path}`),
    ['POST shelves', 'POST books', 'PUT shelves/1000'],
  );
  await assert.rejects(w.proposeShelf({name: 'redes'}), {code: 'DUPLICATE'});
});

test('Configuración: BOOKSTACK_WRITE_SHELVES y BOOKSTACK_WRITE_ALL activan la escritura', async () => {
  const {loadConfig} = await import('../src/config.mjs');
  const base = {BOOKSTACK_URL: 'https://wiki.test', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'};
  const shelves = loadConfig({...base, BOOKSTACK_WRITE_SHELVES: '2, 4'});
  assert.deepEqual([shelves.write_enabled, shelves.write_shelves], [true, [2, 4]]);
  assert.equal(loadConfig({...base, BOOKSTACK_WRITE_ALL: 'true'}).write_enabled, true);
  assert.equal(loadConfig(base).write_enabled, false);
  assert.throws(() => loadConfig({...base, BOOKSTACK_WRITE_SHELVES: 'redes'}));
});

/** Índice falso: páginas por libro y capítulo, y una búsqueda que devuelve las que se le indiquen. */
const fakeIndex = (pages, hits) => ({
  ready: true,
  pages: new Map(pages.map(p => [p.id, p])),
  search: async () => ({results: hits.map(id => ({id, p: pages.find(p => p.id === id)}))}),
});
const PAGES = [
  {id: 1, name: 'Crear una VLAN', book_id: 20, chapter_id: 200},
  {id: 2, name: 'Puerto de acceso', book_id: 20, chapter_id: 200},
  {id: 3, name: 'Copiar la configuración a TFTP', book_id: 20, chapter_id: null},
  {id: 4, name: 'Crear VM desde plantilla', book_id: 10, chapter_id: 100},
];

test('Relacionado: solo datos, dónde están las páginas parecidas y qué hay dentro, sin puntuar', async () => {
  const wiki = fakeWiki();
  const s = new WikiStructure(wiki, cfg({write_shelves: [2]}), fakeIndex(PAGES, [3, 1, 2]));
  const map = await s.map({topic: 'backup de la configuración del switch'});
  assert.deepEqual(
    map.relacionado.map(x => [x.libro.nombre, x.capitulo?.nombre ?? null, x.paginas_parecidas.length]),
    [
      ['Cisco', null, 1],
      ['Cisco', 'VLANs', 2],
    ],
  );
  assert.ok(
    map.relacionado.every(x => !('afinidad' in x)),
    'sin puntuaciones que parezcan decisiones',
  );
  const cisco = map.estantes[1].libros[0];
  assert.deepEqual(cisco.capitulos[0].titulos, ['Crear una VLAN', 'Puerto de acceso']);
  assert.deepEqual(cisco.titulos_sin_capitulo, ['Copiar la configuración a TFTP']);
  assert.equal(map.estantes[0].libros[0].capitulos[0].titulos, undefined, 'otros libros sin títulos');
  const none = await new WikiStructure(wiki, cfg({write_enabled: false}), fakeIndex(PAGES, [])).map({topic: 'Ansible'});
  assert.deepEqual(none.relacionado, []);
  assert.match(none.nota_relacionado, /tema nuevo/);
});

test('Wiki grande: el mapa se resume por tamaño y despliega lo pedido', async () => {
  const wiki = fakeWiki();
  for (let i = 0; i < 400; i++) wiki.books.push({id: 5000 + i, name: `Producto ${i}`});
  wiki.shelves[2].books.push(...wiki.books.slice(4).map(b => b.id));
  for (let i = 0; i < 500; i++) wiki.chapters.push({id: 9000 + i, name: `Tema ${i}`, book_id: 5000 + (i % 400)});
  const s = new WikiStructure(wiki, cfg({write_all: true}));
  const map = await s.map({book_id: 20});
  assert.ok(map.resumido);
  assert.equal(map.estantes[2].num_libros, 400, 'el estante grande sale con su recuento');
  const cisco = map.estantes[1].libros.find(b => b.nombre === 'Cisco');
  assert.deepEqual(
    cisco.capitulos.map(c => c.nombre),
    ['VLANs', 'Enrutamiento'],
  );
  assert.ok(JSON.stringify(map).length < 16000, 'cabe en el contexto');
  const shelf = await s.map({shelf_id: 3});
  assert.equal(shelf.estantes[2].libros.length, 400);
});

test('Colocar el libro en el estante falla: repetir no crea otro libro y lo coloca', async () => {
  const wiki = fakeWiki();
  const send = wiki.send;
  let fail = true;
  wiki.send = async (m, path, body) => {
    if (m === 'PUT' && fail) {
      fail = false;
      const {AppError} = await import('../src/errors.mjs');
      throw new AppError('ACCESS_DENIED', 'Sin permiso.');
    }
    return send(m, path, body);
  };
  const w = writer(wiki, {write_shelves: [1]});
  const p = await w.proposeBook({name: 'Hyper-V', shelf_id: 1});
  await assert.rejects(
    w.apply({change_id: p.change_id, confirmed: true}),
    e => (e.code === 'PARTIAL' && /falta colocar/i.test(e.message)) || /Sí se ha creado el libro/.test(e.message),
  );
  const r = await w.apply({change_id: p.change_id, confirmed: true});
  assert.equal(r.aplicado, true);
  assert.equal(typeof r.libro.id, 'number');
  assert.equal(wiki.books.filter(b => b.name === 'Hyper-V').length, 1, 'un solo libro');
  assert.ok(wiki.shelves[0].books.includes(r.libro.id), 'colocado en el estante');
});

test('Libro con el nombre de otro de otro estante: se permite con aviso; en el mismo estante, no', async () => {
  const wiki = fakeWiki();
  wiki.shelves[3].books = [40];
  const w = writer(wiki, {write_all: true});
  const p = await w.proposeBook({name: 'Cisco', shelf_id: 4});
  assert.match(p.aviso, /20 «Cisco»/);
  await assert.rejects(w.proposeBook({name: 'cisco', shelf_id: 2}), {code: 'DUPLICATE'});
});

test('Estante por nombre: exacto, nunca por un trozo del nombre', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_all: true});
  // «Redes» no es «Redes avanzadas»: sin create_shelf, pide elegir; con create_shelf, lo crea.
  wiki.shelves[1].name = 'Redes avanzadas';
  await assert.rejects(w.proposeBook({name: 'Arista', shelf_name: 'Redes'}), {code: 'INVALID'});
  const p = await w.proposeBook({name: 'Arista', shelf_name: 'Redes', create_shelf: true});
  assert.deepEqual(p.nuevo_libro.estante, {nombre: 'Redes', nuevo: true});
});

test('Al aplicar, el alcance por estante se lee en el acto: un libro sacado del estante ya no se edita', async () => {
  const wiki = fakeWiki();
  const w = writer(wiki, {write_shelves: [2]});
  const p = await w.proposeNewPage({book_id: 20, name: 'Nueva', markdown: 'x'});
  wiki.shelves[1].books = []; // alguien saca Cisco del estante Redes
  await assert.rejects(w.apply({change_id: p.change_id, confirmed: true}), {code: 'WRITE_NOT_ALLOWED'});
});

test('Wiki sin estantes: los libros salen sueltos y se puede crear el libro sin estante con escritura total', async () => {
  const wiki = fakeWiki();
  wiki.shelves = [];
  const map = await new WikiStructure(wiki, cfg({write_all: true})).map({});
  assert.deepEqual(
    map.libros_sin_estante.map(b => b.nombre),
    ['VMware', 'Proxmox', 'Cisco', 'Bash'],
  );
  const w = writer(wiki, {write_all: true});
  const p = await w.proposeBook({name: 'Ansible'});
  assert.equal(p.nuevo_libro.estante, 'sin estante');
});

test('Embeddings y rerank: HTTPS, o HTTP solo en local o con nombre de contenedor', async () => {
  const {loadConfig} = await import('../src/config.mjs');
  const base = {BOOKSTACK_URL: 'https://wiki.test', BOOKSTACK_TOKEN_ID: 'a', BOOKSTACK_TOKEN_SECRET: 'b'};
  for (const ok of [
    'https://ia.example.com/v1/embeddings',
    'http://embeddings:8080/v1/embeddings',
    'http://127.0.0.1:8080/v1/embeddings',
  ])
    assert.doesNotThrow(() => loadConfig({...base, EMBED_URL: ok, EMBED_MODEL: 'm'}), ok);
  assert.throws(
    () => loadConfig({...base, EMBED_URL: 'http://ia.example.com/v1/embeddings', EMBED_MODEL: 'm'}),
    /HTTPS/,
  );
});
