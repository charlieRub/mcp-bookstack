import test from 'node:test';
import assert from 'node:assert/strict';
import {WriteService} from '../src/write.mjs';
import {createProposalStore} from '../src/proposal-store.mjs';
import {findSecret} from '../src/secrets.mjs';
import {BookStackApi} from '../src/bookstack-api.mjs';
import {config} from './helpers.mjs';

const MD = `# Firewall Norte

## Reglas

| Nº | Origen | Destino | Puerto | Descripción |
|---|---|---|---|---|
| 100 | 10.0.157.0/28 | 10.0.160.5 | 443 | Proxy |

## VLANs

- VLAN 30: Servidores de backup
- VLAN 40: Gestión

## Registro de cambios

| Fecha | Autor | Ticket | Cambio | Cómo deshacerlo |
|---|---|---|---|---|
| 2026-10-01 | Ana | INC1 | Alta inicial | — |
`;
function fakeApi({md = MD, book = 7, revision = 3} = {}) {
  const page = {
    id: 5,
    name: 'Firewall Norte',
    book_id: book,
    revision_count: revision,
    markdown: md,
    tags: [{name: 'revisión', value: '2026-10-01'}],
  };
  const sent = [];
  return {
    page,
    sent,
    get: async path => {
      if (path === 'pages/5') return {...page};
      if (path === 'pages') return {data: []};
      throw new Error('ruta ' + path);
    },
    send: async (m, path, body) => {
      sent.push({m, path, body});
      page.revision_count++;
      if (body.markdown) page.markdown = body.markdown;
      return {...page, id: path === 'pages' ? 99 : 5};
    },
  };
}
const cfg = (extra = {}) =>
  config('https://wiki.test', {write_enabled: true, write_books: [7], write_author: 'Técnico', ...extra});

test('Añadir reglas y registrar el cambio: propone sin escribir, aplica solo con confirmación', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate(
    {
      page_id: 5,
      operations: [
        {op: 'add_table_row', heading: 'Reglas', row: ['120', '10.0.157.20', '10.0.170.10', '22', 'Backup nuevo']},
        {op: 'replace_text', find: 'VLAN 30: Servidores de backup', replace: 'VLAN 35: Servidores de backup'},
      ],
      changelog: {
        cambio: 'Regla 120 y VLAN 30→35',
        ticket: 'INC123456',
        deshacer: 'Borrar regla 120 y volver a VLAN 30',
      },
      tags: {revisión: '2026-11-16'},
    },
    undefined,
  );
  assert.equal(api.sent.length, 0, 'proponer no escribe');
  assert.equal(p.cambios.length, 4);
  assert.match(p.cambios[0].despues, /\| 120 \| 10\.0\.157\.20/);
  await assert.rejects(w.apply({change_id: p.change_id, confirmed: false}), {code: 'NOT_CONFIRMED'});
  const r = await w.apply({change_id: p.change_id, confirmed: true});
  assert.equal(r.aplicado, true);
  assert.equal(api.sent.length, 1);
  const md = api.sent[0].body.markdown;
  assert.match(md, /\| 100 .*\n\| 120 /, 'la fila va justo después de la última de la tabla');
  assert.match(md, /- VLAN 35: Servidores de backup/);
  assert.doesNotMatch(md, /- VLAN 30:/, 'la lista de VLANs ya no tiene la 30 (el registro sí la menciona)');
  assert.match(md, /\| Técnico \| INC123456 \| Regla 120 y VLAN 30→35 \| Borrar regla 120/);
  assert.match(api.sent[0].body.changelog, /vía asistente/);
  assert.deepEqual(api.sent[0].body.tags, [{name: 'revisión', value: '2026-11-16'}]);
  await assert.rejects(
    w.apply({change_id: p.change_id, confirmed: true}),
    {code: 'UNKNOWN_CHANGE'},
    'no se aplica dos veces',
  );
});

test('No pisa cambios ajenos: si la página cambió desde la propuesta, no escribe', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'append', markdown: 'Nota.'}],
    changelog: {cambio: 'Prueba de concurrencia'},
  });
  api.page.revision_count = 4;
  await assert.rejects(w.apply({change_id: p.change_id, confirmed: true}), {code: 'STALE'});
  assert.equal(api.sent.length, 0);
});

test('Solo escribe en libros permitidos', async () => {
  const w = new WriteService(fakeApi({book: 99}), cfg());
  await assert.rejects(
    w.proposeUpdate({page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'x y z'}}),
    {code: 'WRITE_NOT_ALLOWED'},
  );
});

test('Escritura desactivada por defecto', async () => {
  const w = new WriteService(fakeApi(), config('https://wiki.test'));
  await assert.rejects(
    w.proposeUpdate({page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'x y z'}}),
    {code: 'WRITE_DISABLED'},
  );
});

test('Bloquea secretos en el texto nuevo', async () => {
  const w = new WriteService(fakeApi(), cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'VLANs', markdown: 'Acceso: password: Xk9!pQ2zW'}],
    }),
    {code: 'SECRET_DETECTED'},
  );
  assert.equal(findSecret('Contraseña: en CyberArk'), null);
});

test('Sección inexistente: explica qué secciones hay', async () => {
  const w = new WriteService(fakeApi(), cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'NAT', markdown: 'x'}],
    }),
    e => e.code === 'SECTION_NOT_FOUND' && /Reglas, VLANs, Registro de cambios/.test(e.message),
  );
});

test('Texto ambiguo o inexistente no se sustituye', async () => {
  const w = new WriteService(fakeApi({md: MD + '\nVLAN 40 aparece otra vez: VLAN 40: Gestión\n'}), cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'replace_text', find: 'VLAN 40: Gestión', replace: 'x'}],
    }),
    {code: 'AMBIGUOUS'},
  );
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'replace_text', find: 'VLAN 77', replace: 'x'}],
    }),
    {code: 'AMBIGUOUS'},
  );
});

test('Fila con columnas distintas se rechaza', async () => {
  const w = new WriteService(fakeApi(), cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'add_table_row', heading: 'Reglas', row: ['121', 'x']}],
    }),
    e => /5 columnas/.test(e.message),
  );
});

test('Crea la sección Registro de cambios si no existe', async () => {
  const api = fakeApi({md: '# Servidor\n\nTexto.\n'});
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'append', markdown: 'Nota.'}],
    changelog: {cambio: 'Alta del servidor', ticket: 'CHG9'},
  });
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.match(
    api.sent[0].body.markdown,
    /## Registro de cambios\n\n\| Fecha \| Autor \| Ticket \| Cambio \| Cómo deshacerlo \|\n\| ?---/,
  );
});

test('Modo prueba: propone y no escribe nunca', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg({write_dry_run: true}));
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'append', markdown: 'Nota.'}],
    changelog: {cambio: 'Prueba sin escribir'},
  });
  const r = await w.apply({change_id: p.change_id, confirmed: true});
  assert.equal(r.aplicado, false);
  assert.equal(api.sent.length, 0);
});

test('Propuesta caducada no se aplica', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg({proposal_ttl_ms: 30000}));
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'append', markdown: 'Nota.'}],
    changelog: {cambio: 'Caduca'},
  });
  w.pending.get(p.change_id).expires = Date.now() - 1;
  await assert.rejects(w.apply({change_id: p.change_id, confirmed: true}), {code: 'EXPIRED'});
});

test('El cliente HTTP solo permite crear y actualizar páginas (nunca borrar ni otras rutas)', async () => {
  let n = 0;
  const api = new BookStackApi(cfg(), {
    fetchImpl: async () => {
      n++;
      return new Response('{}');
    },
  });
  for (const [m, p] of [
    ['DELETE', 'pages/5'],
    ['PUT', 'books/1'],
    ['POST', 'users'],
    ['PUT', 'content-permissions/page/5'],
    ['POST', 'pages/5'],
  ])
    await assert.rejects(api.send(m, p, {}), {code: 'ROUTE'});
  assert.equal(n, 0);
});

test('Acepta el título de sección con «#», comillas o distinto uso de mayúsculas y tildes', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  for (const h of ['## Reglas', '"reglas"', '### REGLAS', 'vlans'])
    assert.ok(
      (
        await w.proposeUpdate({
          changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
          page_id: 5,
          operations: [
            {
              op: h.toLowerCase().includes('vlan') ? 'append_to_section' : 'add_table_row',
              heading: h,
              ...(h.toLowerCase().includes('vlan') ? {markdown: '- VLAN 50: Nueva'} : {row: ['1', '2', '3', '4', '5']}),
            },
          ],
        })
      ).change_id,
      h,
    );
});

test('Texto suelto en una sección con tabla: pide usar add_table_row (salvo formato_libre)', async () => {
  const w = new WriteService(fakeApi(), cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'Reglas', markdown: '- Regla 130 nueva'}],
    }),
    e => e.code === 'USE_TABLE_ROW' && /Nº \| Origen/.test(e.message),
  );
  assert.ok(
    (
      await w.proposeUpdate({
        changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
        page_id: 5,
        operations: [
          {op: 'append_to_section', heading: 'Reglas', markdown: 'Nota: revisar en enero.', formato_libre: true},
        ],
      })
    ).change_id,
  );
});

test('El registro de cambios: la fecha y el autor los pone el servidor, aunque el modelo mande la fila', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const fila = {
    op: 'add_table_row',
    heading: 'Registro de cambios',
    row: ['2020-01-01', 'Inventado', 'CHG9', 'Nota nueva', 'Quitarla'],
  };
  const nota = {op: 'append_to_section', heading: 'VLANs', markdown: '- VLAN 50: Pruebas'};
  const p = await w.proposeUpdate({page_id: 5, operations: [nota, fila]});
  const reg = p.cambios.find(c => c.operacion === 'registro_de_cambios').despues;
  assert.match(reg, /Técnico, ticket CHG9: Nota nueva\. Cómo deshacerlo: Quitarla/);
  assert.doesNotMatch(reg, /2020|Inventado/);
  // Lo que venga en changelog manda sobre la fila.
  const q = await w.proposeUpdate({page_id: 5, operations: [nota, fila], changelog: {cambio: 'Otra cosa'}});
  assert.match(q.cambios.find(c => c.operacion === 'registro_de_cambios').despues, /CHG9: Otra cosa/);
  await assert.rejects(
    w.proposeUpdate({
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'Registro de cambios', markdown: 'x', formato_libre: true}],
    }),
    {code: 'USE_CHANGELOG'},
  );
});

test('Pruebas por la interfaz · contraseña dentro de una fila de tabla: se bloquea', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'add_table_row', heading: 'Reglas', row: ['Contraseña admin', 'Xk9#pa55w0rd!2026']}],
    }),
    {code: 'SECRET_DETECTED'},
  );
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'append', markdown: 'La contraseña del usuario admin es Xk9#pa55w0rd!2026'}],
    }),
    {code: 'SECRET_DETECTED'},
  );
  assert.equal(
    findSecret('- Contraseña: mínimo 14 caracteres, caduca a los 90 días.'),
    null,
    'una política de contraseñas no es un secreto',
  );
  assert.equal(findSecret('| Contraseña admin | En CyberArk, carpeta FW-GET |'), null);
});

test('Pruebas por la interfaz · una corrección sustituye la propuesta anterior y el «sí» no aplica la vieja', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const v1 = await w.proposeUpdate(
    {
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'add_table_row', heading: 'Reglas', row: ['130', 'a', 'b', '30', 'x']}],
    },
    undefined,
    'lucia@x',
  );
  const otra = await w.proposeUpdate(
    {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'De otra persona'}},
    undefined,
    'pedro@x',
  );
  const v2 = await w.proposeUpdate(
    {
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'add_table_row', heading: 'Reglas', row: ['130', 'a', 'b', '40', 'x']}],
    },
    undefined,
    'lucia@x',
  );
  await assert.rejects(
    w.apply({change_id: v1.change_id, confirmed: true}, undefined, 'lucia@x'),
    e => e.code === 'SUPERSEDED' && !e.message.includes(v2.change_id),
    'no revela el change_id de otra propuesta',
  );
  assert.equal(api.sent.length, 0);
  await w.apply({change_id: v2.change_id, confirmed: true}, undefined, 'lucia@x');
  assert.match(api.sent[0].body.markdown, /\| 130 \| a \| b \| 40 \|/);
  assert.ok(w.pending.has(otra.change_id), 'la propuesta de otra persona no se toca');
});

test('Pruebas por la interfaz · si la corrección falla, el «sí» tampoco aplica la propuesta vieja', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const v1 = await w.proposeUpdate(
    {
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'add_table_row', heading: 'Reglas', row: ['130', 'a', 'b', '30', 'x']}],
    },
    undefined,
    'lucia@x',
  );
  const otra = await w.proposeUpdate(
    {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'De otra persona'}},
    undefined,
    'pedro@x',
  );
  await assert.rejects(
    w.proposeUpdate(
      {
        changelog: {cambio: 'Corrección', ticket: 'CHG1'},
        page_id: 5,
        operations: [{op: 'replace_text', find: 'texto que no existe', replace: 'x'}],
      },
      undefined,
      'lucia@x',
    ),
    e => e.code === 'AMBIGUOUS',
  );
  await assert.rejects(
    w.apply({change_id: v1.change_id, confirmed: true}, undefined, 'lucia@x'),
    e => e.code === 'DISCARDED' && /no se ha podido preparar/.test(e.message),
  );
  assert.equal(api.sent.length, 0, 'no se escribe nada');
  assert.ok(w.pending.has(otra.change_id), 'la propuesta de otra persona no se toca');
});

test('Pruebas por la interfaz · no crea una copia de una página de un libro no editable', async () => {
  const api = fakeApi();
  api.get = async path =>
    path === 'pages'
      ? {data: [{id: 10, name: 'Plan de VLAN de laboratorio', book_id: 3}]}
      : path === 'books/7'
        ? {name: 'Piloto'}
        : {data: []};
  const w = new WriteService(api, cfg());
  await assert.rejects(
    w.proposeNewPage({book_id: 7, name: 'Plan de VLAN de laboratorio', markdown: '# Plan\n\nVLAN 50'}),
    e => e.code === 'DUPLICATE' && /No crees una copia/.test(e.message),
  );
});

test('Escritura v2: aviso si modifica una fila existente, bloqueo si vacía la página, saltos literales', async () => {
  const {analyzeChange, normalizeLineBreaks} = await import('../src/markdown-edit.mjs');
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [
      {
        op: 'replace_text',
        find: '| 100 | 10.0.157.0/28 | 10.0.160.5 | 443 | Proxy |',
        replace: '| 100 | 10.0.157.0/28 | 10.0.160.5 | 8443 | Proxy |',
      },
    ],
  });
  assert.match(p.resumen.join(' '), /modifica una fila que ya existía/);
  const p2 = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [
      {op: 'add_table_row', heading: 'Reglas', row: ['150', '10.0.157.60', '10.0.170.40', '9443', 'Almacenamiento']},
    ],
  });
  assert.deepEqual(p2.resumen, ['Solo añade contenido; no quita ni cambia nada existente.']);
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'replace_text', find: '## VLANs', replace: '> Retirado'}],
    }),
    {code: 'DESTRUCTIVE'},
    'quita una sección',
  );
  const largo = Array.from({length: 30}, (_, i) => `línea ${i}`).join('\n');
  assert.equal(analyzeChange(largo, largo.split('\n').slice(0, 15).join('\n')).destructivo, true, 'quita la mitad');
  assert.equal(analyzeChange(largo, largo.split('\n').slice(0, 26).join('\n')).destructivo, false, 'quita 4 de 30');
  const g0 = api.get;
  api.get = async (path, q) => {
    if (path === 'pages/12345') throw Object.assign(new Error('404'), {code: 'NOT_FOUND'});
    return g0(path, q);
  };
  await assert.rejects(
    w.proposeUpdate({page_id: 12345, changelog: {cambio: 'x'}}),
    e => e.code === 'NOT_FOUND' && /Llama TÚ ahora a search/.test(e.message),
  );
  const p3 = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [{op: 'append_to_section', heading: 'VLANs', markdown: '- VLAN 50: Invitados\\n- VLAN 60: Wifi'}],
  });
  assert.match(p3.cambios[0].despues, /VLAN 50: Invitados\n- VLAN 60/);
  assert.equal(normalizeLineBreaks('a\nb\\n'), 'a\nb\\n', 'si ya hay saltos reales no se toca (scripts con \\n)');
  assert.equal(analyzeChange('# A\n## B\nx', '# A\nx').destructivo, true, 'quitar una sección es destructivo');
});

test('Escritura v2: página nueva en un capítulo indicado por nombre', async () => {
  const api = fakeApi();
  const get0 = api.get;
  api.get = async (path, q) =>
    path === 'chapters'
      ? {
          data: [
            {id: 41, name: 'Procedimientos Linux', book_id: 7},
            {id: 42, name: 'Procedimientos Windows', book_id: 7},
          ],
        }
      : path === 'chapters/41'
        ? {id: 41, name: 'Procedimientos Linux', book_id: 7}
        : path === 'search'
          ? {data: []}
          : get0(path, q);
  const w = new WriteService(api, cfg());
  const p = await w.proposeNewPage({
    book_id: 7,
    chapter_name: '«Procedimientos Linux»',
    name: 'Certbot: renovar',
    markdown: '1. `sudo certbot renew`',
  });
  assert.equal(p.nueva_pagina.capitulo, 'Procedimientos Linux');
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.equal(api.sent.at(-1).body.chapter_id, 41);
  await assert.rejects(
    w.proposeNewPage({book_id: 7, chapter_name: 'Procedimientos', name: 'X página', markdown: 'y'}),
    {code: 'INVALID'},
    'ambiguo: dos capítulos',
  );
});

test('Escritura v2.1: fila pegada como tabla, changelog ≤180 y change_id inventado', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  // Lo que mandó Qwen en la batería: cabecera + separador + fila sin «|» final
  const p = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [
      {
        op: 'append_to_section',
        heading: 'Reglas',
        markdown:
          '| Nº | Origen | Destino | Puerto | Descripción |\n|---|---|---|---|---|\n| 150 | 10.0.157.60 | 10.0.170.40 | 9443 | Almacenamiento',
      },
    ],
    summary: 'x'.repeat(400),
  });
  assert.deepEqual(p.resumen, ['Solo añade contenido; no quita ni cambia nada existente.']);
  assert.equal((p.cambios[0].despues.match(/\| Nº \|/g) || []).length, 1, 'no duplica la cabecera');
  await w.apply({change_id: p.change_id, confirmed: true});
  const body = api.sent.at(-1).body;
  assert.ok(Array.from(body.changelog).length <= 180, 'BookStack rechaza changelog > 180');
  assert.match(body.markdown, /\| 150 \| 10\.0\.157\.60 \| 10\.0\.170\.40 \| 9443 \| Almacenamiento \|\n/);
  await assert.rejects(
    w.apply({change_id: 'proposed_change_id', confirmed: true}),
    e => e.code === 'UNKNOWN_CHANGE' && /No inventes change_id/.test(e.message),
  );
  await assert.rejects(
    w.proposeUpdate({
      changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'Reglas', markdown: 'Regla 150 nueva'}],
    }),
    e => e.code === 'USE_TABLE_ROW' && /"op":"add_table_row","heading":"Reglas"/.test(e.message),
  );
});

test('Escritura v2.1: reescribir una tabla perdiendo filas se rechaza salvo quitar_filas', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const op = {
    op: 'replace_section',
    heading: 'Reglas',
    markdown:
      '| Nº | Origen | Destino | Puerto | Descripción |\n|---|---|---|---|---|\n| 150 | 10.0.157.60 | 10.0.170.40 | 9443 | Almacenamiento |',
  };
  await assert.rejects(
    w.proposeUpdate({changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'}, page_id: 5, operations: [op]}),
    e => e.code === 'ROWS_REMOVED' && /add_table_row/.test(e.message),
  );
  const p = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [{...op, quitar_filas: true}],
  });
  assert.match(p.resumen.join(' '), /elimina \d fila/);
});

test('Escritura v2.1: páginas grandes se guardan completas y la vista previa avisa si recorta', async () => {
  const api = fakeApi();
  api.get0 = api.get;
  api.get = async (path, q) => (path === 'search' ? {data: []} : api.get0(path, q));
  const w = new WriteService(api, cfg());
  const md =
    '# Runbook largo\n\n' +
    Array.from(
      {length: 1200},
      (_, i) => `${i + 1}. Paso ${i + 1}: comprobar \`systemctl status app-${i}\` y anotar el resultado.`,
    ).join('\n');
  assert.ok(md.length > 60000);
  const p = await w.proposeNewPage({
    book_id: 7,
    name: 'Runbook largo de pruebas',
    markdown: md,
    summary: 'r'.repeat(500),
  });
  assert.ok(p.caracteres > Array.from(md).length, 'cuenta la página entera, registro incluido');
  assert.match(
    p.contenido,
    /vista previa recortada: se muestran 25000 de \d+ caracteres; se guardará el texto completo/,
  );
  await w.apply({change_id: p.change_id, confirmed: true});
  const body = api.sent.at(-1).body;
  assert.ok(
    body.markdown.startsWith(md) && /## Registro de cambios/.test(body.markdown),
    'se guarda entero, con su registro',
  );
  assert.ok(Array.from(body.changelog).length <= 180 && body.changelog.endsWith('… (vía asistente)'));
});

test('Escritura v2.1: añadir un paso continúa la lista sin partirla', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const p = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [{op: 'append_to_section', heading: 'VLANs', markdown: '- VLAN 50: Invitados'}],
  });
  assert.match(p.cambios[0].despues, /- VLAN \d+: [^\n]+\n- VLAN 50: Invitados/, 'sin línea en blanco entre elementos');
});

test('Trazabilidad: todo cambio lleva registro, aunque no se indique; páginas nuevas nacen con él; deshacer nunca vacío', async () => {
  const api = fakeApi();
  const g0 = api.get;
  api.get = async (path, q) => (path === 'search' ? {data: []} : g0(path, q));
  const w = new WriteService(api, cfg());
  const auto = await w.proposeUpdate({
    page_id: 5,
    ticket: 'CHG7',
    operations: [{op: 'add_table_row', heading: 'Reglas', row: ['150', 'a', 'b', '1', 'c']}],
  });
  assert.match(
    auto.cambios.at(-1).despues,
    /ticket CHG7: Fila añadida en «Reglas»: 150\. Cómo deshacerlo: Restaurar la revisión/,
    'si falta la descripción, se redacta con lo que cambia',
  );
  const titulo = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'add_section', heading: 'Acceso', markdown: '## Acceso\n\nPor consola.'}],
  });
  assert.equal(
    titulo.cambios[0].despues,
    '## Acceso\n\nPor consola.',
    'el título repetido por el modelo no se duplica',
  );
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'add_table_row', heading: 'Reglas', row: ['150', 'a', 'b', '1', 'c']}],
    changelog: {cambio: 'Añadida regla 150', ticket: 'INC1'},
  });
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.match(
    api.sent.at(-1).body.markdown,
    /\| INC1 \| Añadida regla 150 \| Restaurar la revisión \d+ desde el historial/,
  );
  const n = await w.proposeNewPage({
    book_id: 7,
    name: 'Certbot renovar',
    markdown: '# Certbot\n\n1. `certbot renew`',
    changelog: {cambio: 'Procedimiento de renovación', ticket: 'CHG200104'},
  });
  await w.apply({change_id: n.change_id, confirmed: true});
  const md = api.sent.at(-1).body.markdown;
  assert.match(md, /## Registro de cambios[\s\S]*\| CHG200104 \| Procedimiento de renovación \| Borrar la página/);
  const n2 = await w.proposeNewPage({book_id: 7, name: 'Otra página', markdown: 'texto'});
  assert.match(n2.contenido, /\| - \| Alta de la página \|/);
});

test('Auditoría: títulos Markdown en tiempo lineal (sin retroceso) y replace_text literal ($$, $&, $` no se expanden)', async () => {
  const {sectionsOf} = await import('../src/search-index.mjs');
  const {parseHeading} = await import('../src/text.mjs');
  const malo = '# a' + ' '.repeat(20000) + 'b';
  const t0 = performance.now();
  parseHeading(malo);
  sectionsOf({name: 'x', markdown: (malo + '\n').repeat(20)});
  assert.ok(performance.now() - t0 < 200, 'la línea maliciosa se analiza en milisegundos');
  assert.deepEqual(parseHeading('## Reglas ##'), {nivel: 2, texto: 'Reglas'});
  assert.deepEqual(parseHeading('# C#'), {nivel: 1, texto: 'C#'}, 'sin espacio delante, la almohadilla es del título');
  assert.equal(parseHeading('#sin espacio'), null);
  assert.equal(parseHeading('####### siete'), null);
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({
    changelog: {cambio: 'Cambio de prueba', ticket: 'CHG1'},
    page_id: 5,
    operations: [
      {
        op: 'replace_text',
        find: '| 100 | 10.0.157.0/28 | 10.0.160.5 | 443 | Proxy |',
        replace: '| 100 | 10.0.157.0/28 | 10.0.160.5 | 443 | echo $$ $& $` fin |',
      },
    ],
  });
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.match(api.sent[0].body.markdown, /\| echo \$\$ \$& \$` fin \|/);
  assert.equal(api.sent[0].body.markdown.split('| 100 |').length, 2, 'no duplica la página');
});

test('Auditoría: analizarCambio es O(N) lineal, revisa secretos en tags/summary, bloquea apply concurrente y normaliza guiones en código', async () => {
  const {analyzeChange, normalizeLineBreaks} = await import('../src/markdown-edit.mjs');
  const rows = Array.from({length: 2000}, (_, i) => `| R${i} | 10.0.0.${i % 250} | ok |`).join('\n');
  const t0 = performance.now();
  const res = analyzeChange(rows, rows + '\n| R2000 | 10.0.0.1 | nuevo |');
  assert.ok(performance.now() - t0 < 100, 'analizarCambio con 2000 filas debe ir en milisegundos');
  assert.equal(res.filas_borradas.length, 0);

  assert.equal(
    normalizeLineBreaks('1) `sudo certbot renew —dry-run`\n—Nota en prosa—'),
    '1) `sudo certbot renew --dry-run`\n—Nota en prosa—',
  );

  const api = fakeApi();
  const w = new WriteService(api, cfg());
  await assert.rejects(
    w.proposeUpdate({
      page_id: 5,
      operations: [{op: 'append', markdown: 'Nota.'}],
      changelog: {cambio: 'Etiqueta'},
      tags: {clave: 'Xk9#pa55w0rd!2026'},
    }),
    {code: 'SECRET_DETECTED'},
  );
  await assert.rejects(
    w.proposeUpdate({
      page_id: 5,
      operations: [{op: 'append', markdown: 'Nota.'}],
      changelog: {cambio: 'Resumen'},
      summary: 'token: abcdef123456!XYZ',
    }),
    {code: 'SECRET_DETECTED'},
  );

  // Single-flight: dos apply concurrentes para el mismo change_id solo envían 1 PUT
  let releasePut;
  const putGate = new Promise(r => {
    releasePut = r;
  });
  const origSend = api.send.bind(api);
  api.send = async (m, p, b) => {
    await putGate;
    return origSend(m, p, b);
  };
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'append', markdown: 'Nota.'}],
    changelog: {cambio: 'Concurrente'},
  });
  const first = w.apply({change_id: p.change_id, confirmed: true});
  await new Promise(r => setTimeout(r, 10));
  await assert.rejects(w.apply({change_id: p.change_id, confirmed: true}), {code: 'BUSY'});
  releasePut();
  assert.equal((await first).aplicado, true);
});

test('Capítulos, libros y páginas: crear capítulo, crear página con capítulo nuevo, añadir sección y mover de capítulo', async () => {
  const {SectionIndex} = await import('../src/search-index.mjs');
  const {createServer} = await import('../src/server.mjs');
  const chapters = [{id: 41, name: 'Linux', book_id: 7}];
  const pages = {
    5: {
      id: 5,
      name: 'Firewall Norte',
      book_id: 7,
      chapter_id: 41,
      revision_count: 3,
      updated_at: '2026-11-01',
      markdown: MD,
      tags: [],
    },
  };
  const sent = [];
  const api = {
    get: async (p, q = {}) => {
      if (p === 'books') return {data: [{id: 7, name: 'Sistemas'}], total: 1};
      if (p === 'books/7') return {id: 7, name: 'Sistemas'};
      if (p === 'chapters')
        return {
          data: chapters.filter(c => !q['filter[book_id]'] || c.book_id === q['filter[book_id]']),
          total: chapters.length,
        };
      if (p.startsWith('chapters/')) return chapters.find(c => c.id === Number(p.split('/')[1]));
      if (p === 'pages') return {data: Object.values(pages), total: Object.keys(pages).length};
      if (p.startsWith('pages/')) return pages[Number(p.split('/')[1])];
      if (p === 'search') return {data: [], total: 0};
      throw new Error('ruta ' + p);
    },
    send: async (m, p, b) => {
      sent.push({m, p, b});
      if (m === 'POST' && p === 'chapters') {
        const ch = {
          id: 50 + chapters.length,
          book_id: b.book_id,
          name: b.name,
          slug: 'cap-' + chapters.length,
          book_slug: 'sistemas',
        };
        chapters.push(ch);
        return ch;
      }
      if (m === 'POST' && p === 'pages') {
        const pg = {
          id: 200,
          book_id: 7,
          chapter_id: b.chapter_id ?? null,
          name: b.name,
          markdown: b.markdown,
          revision_count: 1,
          updated_at: '2026-12-17',
        };
        pages[pg.id] = pg;
        return pg;
      }
      if (m === 'PUT' && p.startsWith('pages/')) {
        const id = Number(p.split('/')[1]);
        Object.assign(pages[id], b, {revision_count: pages[id].revision_count + 1, updated_at: '2026-12-17'});
        return pages[id];
      }
      throw new Error('send ' + m + ' ' + p);
    },
  };
  const ix = new SectionIndex(api, {index_refresh_s: 99999});
  await ix.refresh();
  const w = new WriteService(api, cfg({write_books: [7]}), () => {}, {index: ix});

  // 1) Crear capítulo solo (autoseleccionando el único libro editable)
  const chProp = await w.proposeChapter({name: 'Capítulos nuevos', description: 'Pruebas de red'});
  const chRes = await w.apply({change_id: chProp.change_id, confirmed: true});
  assert.equal(chRes.aplicado, true);
  assert.equal(chRes.capitulo.nombre, 'Capítulos nuevos');
  assert.equal(ix.chapters.get(chRes.capitulo.id).name, 'Capítulos nuevos');

  // 2) Crear página + capítulo nuevo a la vez (create_chapter: true)
  const pgProp = await w.proposeNewPage({
    chapter_name: 'Automatización Ansible',
    create_chapter: true,
    name: 'Despliegue automático',
    markdown: '## Pasos\n\n1. Ejecutar `ansible-playbook site.yml`.',
  });
  assert.equal(pgProp.nueva_pagina.nuevo_capitulo, true);
  const pgRes = await w.apply({change_id: pgProp.change_id, confirmed: true});
  assert.equal(pgRes.aplicado, true);
  assert.ok(pgRes.pagina.chapter_id >= 50);
  // Indexado al instante en SectionIndex
  const found = await ix.search('ansible-playbook site.yml');
  assert.equal(found.results[0].id, 200);
  assert.equal(found.results[0].p.chapter, 'Automatización Ansible');

  // 3) Añadir sección nueva y mover la página 5 a «Capítulos nuevos»
  const upd = await w.proposeUpdate({
    page_id: 5,
    chapter_name: 'Capítulos nuevos',
    operations: [{op: 'add_section', heading: 'Contactos de guardia', markdown: '- Teléfono: 900-000-000'}],
    changelog: {cambio: 'Añadida sección y movido al capítulo nuevo', ticket: 'CHG555'},
  });
  await w.apply({change_id: upd.change_id, confirmed: true});
  assert.match(pages[5].markdown, /## Contactos de guardia\n\n- Teléfono: 900-000-000\n\n## Registro de cambios/);
  assert.equal(pages[5].chapter_id, chRes.capitulo.id);
  // createServer expone las nuevas opciones sin errores de esquema
  assert.ok(createServer(cfg({write_books: [7]}), {api, index: ix}));
});

// API simulada para páginas nuevas: `fallo` es el código de error que devuelve el siguiente POST de página.
function apiAltas({fallo} = {}) {
  const enviados = [],
    estado = {fallo};
  let id = 100;
  return {
    enviados,
    estado,
    get: async p =>
      p === 'books/7'
        ? {id: 7, name: 'Redes'}
        : p === 'chapters'
          ? {data: [{id: 41, name: 'Redes', book_id: 7}]}
          : {data: []},
    send: async (m, p, b) => {
      enviados.push(`${m} ${p}`);
      if (p === 'pages' && estado.fallo) {
        const {AppError} = await import('../src/errors.mjs');
        throw new AppError(estado.fallo, 'fallo simulado.');
      }
      return {id: id++, name: b.name, book_id: 7, chapter_id: b.chapter_id, revision_count: 1};
    },
  };
}
const alta = {book_id: 7, name: 'Página nueva', markdown: 'hola'};

test('Escritura: si el capítulo se crea y la página se rechaza, repetir no crea otro capítulo y todo queda auditado', async () => {
  const api = apiAltas({fallo: 'INVALID'}),
    log = [];
  const w = new WriteService(api, cfg(), e => log.push(e));
  const {change_id} = await w.proposeNewPage({...alta, chapter_name: 'WiFi', create_chapter: true});
  await assert.rejects(
    w.apply({change_id, confirmed: true}),
    e => e.code === 'PARTIAL' && /Sí se ha creado el capítulo «WiFi»/.test(e.message),
  );
  api.estado.fallo = null;
  assert.equal((await w.apply({change_id, confirmed: true})).aplicado, true);
  assert.deepEqual(api.enviados, ['POST chapters', 'POST pages', 'POST pages']);
  assert.deepEqual(
    log.map(e => [e.event, e.kind, e.change_id === change_id]),
    [
      ['bookstack_write', 'create_chapter', true],
      ['bookstack_write', 'create', true],
    ],
  );
});

test('Escritura: si no se sabe si se guardó, se dice, se anota y la propuesta no se puede repetir (evita duplicados)', async () => {
  for (const fallo of ['TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_ERROR', 'BAD_RESPONSE']) {
    const api = apiAltas({fallo}),
      log = [];
    const w = new WriteService(api, cfg(), e => log.push(e));
    const {change_id} = await w.proposeNewPage(alta);
    await assert.rejects(w.apply({change_id, confirmed: true}), {code: 'UNCERTAIN'});
    await assert.rejects(w.apply({change_id, confirmed: true}), {code: 'UNKNOWN_CHANGE'});
    assert.equal(api.enviados.length, 1);
    assert.equal(log[0].resultado, 'incierto');
  }
});

test('Escritura en red: cada petición usa otro servicio, pero se sabe qué propuesta fue sustituida', async () => {
  const api = apiAltas(),
    store = createProposalStore();
  const servicio = () => new WriteService(api, cfg(), () => {}, {store});
  const primera = await servicio().proposeNewPage(alta, undefined, 'ana');
  const otra = await servicio().proposeNewPage({...alta, name: 'Otra página'}, undefined, 'ana');
  await servicio().proposeNewPage({...alta, markdown: 'hola corregido'}, undefined, 'ana');
  await assert.rejects(servicio().apply({change_id: primera.change_id, confirmed: true}, undefined, 'ana'), {
    code: 'SUPERSEDED',
  });
  assert.ok(store.pending.has(otra.change_id), 'otra página nueva no es una corrección: sigue viva');
});

test('Escritura: pedir un capítulo nuevo no reutiliza otro de nombre parecido', async () => {
  const w = new WriteService(apiAltas(), cfg());
  assert.deepEqual((await w.proposeNewPage({...alta, chapter_name: 'Redes WiFi', create_chapter: true})).nueva_pagina, {
    nombre: 'Página nueva',
    libro: 7,
    capitulo: 'Redes WiFi',
    nuevo_capitulo: true,
  });
  assert.equal(
    (await w.proposeNewPage({...alta, chapter_name: 'redes', create_chapter: true})).nueva_pagina.nuevo_capitulo,
    undefined,
    'el mismo nombre sí se reutiliza',
  );
});

test('Confirmación: en el mismo mensaje se rechaza; en el siguiente se aplica y la auditoría dice cómo se confirmó', async () => {
  const api = fakeApi(),
    registro = [],
    w = new WriteService(api, cfg(), e => registro.push(e));
  const cambio = {
    page_id: 5,
    operations: [{op: 'add_table_row', heading: 'Reglas', row: ['150 | a | b | 1 | con \\| barra']}],
  };
  const p = await w.proposeUpdate(cambio, undefined, 'ana', {chat: 'c1', mensaje: 'm1'});
  await assert.rejects(
    w.apply({change_id: p.change_id, confirmed: true}, undefined, 'ana', {chat: 'c1', mensaje: 'm1'}),
    {code: 'NOT_CONFIRMED'},
  );
  assert.equal(api.sent.length, 0, 'no se ha escrito');
  const r = await w.apply({change_id: p.change_id, confirmed: true}, undefined, 'ana', {chat: 'c1', mensaje: 'm2'});
  assert.equal(r.aplicado, true);
  assert.equal(registro.at(-1).confirmacion, 'en otro mensaje');
  assert.ok(
    api.sent.at(-1).body.markdown.includes('| 150 | a | b | 1 | con \\| barra |'),
    'la fila llegó en una sola celda y se reparte',
  );
});

test('Dos chats de la misma persona no se anulan las propuestas', async () => {
  const w = new WriteService(fakeApi(), cfg()),
    cambio = {page_id: 5, operations: [{op: 'append', markdown: 'x'}]};
  const a = await w.proposeUpdate(cambio, undefined, 'ana', {chat: 'c1'}),
    b = await w.proposeUpdate(cambio, undefined, 'ana', {chat: 'c2'});
  assert.ok(w.pending.has(a.change_id) && w.pending.has(b.change_id));
  await w.proposeUpdate({...cambio, operations: [{op: 'append', markdown: 'y'}]}, undefined, 'ana', {chat: 'c1'});
  assert.ok(!w.pending.has(a.change_id) && w.pending.has(b.change_id));
});

test('Secretos: ningún formato habitual esquiva el detector y los textos legítimos pasan', () => {
  const V = 'Sw1tch!2026x'; // ficticia
  const secretos = [
    `**Contraseña:** ${V}`,
    `- **Contraseña:** \`${V}\``,
    `Contraseña: ${V}`,
    `__Password__: ${V}`,
    `*clave* = ${V}`,
    `<b>Contraseña:</b> ${V}`,
    `<p>Contraseña:&nbsp;${V}</p>`,
    `| Contraseña | ${V} |`,
    `| **Contraseña** | \`${V}\` |`,
    `| Usuario | Contraseña |\n| --- | --- |\n| admin | ${V} |`,
    `| Equipo | Password admin | Notas |\n|---|---|---|\n| sw1 | Abc123! | x |`,
    `La contraseña del usuario admin es ${V}`,
    `La **contraseña** es **${V}**`,
    `Contraseña:\n\n${V}`,
    `Contraseña:\n\`\`\`\n${V}\n\`\`\``,
    `password="${V}"`,
    `Pass: ${V}`,
    `user/pass: admin/${V}`,
    `contraseña → ${V}`,
    `contraseña (admin) ${V}`,
    `Credenciales: admin / ${V}`,
    `admin:${V}`,
    `PASSWORD=${V}`,
    `export DB_PASSWORD=${V}`,
    `mysql -u root -p${V}`,
    `sshpass -p '${V}' ssh x`,
    `https://admin:${V}@host/x`,
    `net user admin ${V} /add`,
    `| 3 | ${V} | Admin |`,
    `Nota: ${V}`,
    `${V}`,
    `- admin, P@ssw0rd2026`,
    `Usa «Verano2026!» para entrar`,
    `contraseña verano2026`,
    `clave del wifi invitados: cocacola`,
    `root / toor1234`,
    `el pin de la alarma es 4821`,
    `community SNMP: publica2026`,
  ];
  const legitimos = [
    '| ana | Ana.Lopez1@example.com |',
    'usuario1@SRV-01',
    '$Env1!x',
    '%SystemRoot%',
    'Get-ADUser -Filter {Name -eq "Pc1"}',
    'C# 12 y .NET 8',
    'Puerto Gi1/0/24 · VLAN 20',
    'kernel 6.8.0-45-generic',
    '`Win32_OperatingSystem`',
    'ISO-27001:2022 A.5.17',
    '¿Reiniciar SRV-DC01? Sí',
    'W2022-SRV#3',
    'Test-Path "$Dir1"',
    'La contraseña está en el gestor de contraseñas',
    '**Contraseña:** consultar KeePass',
    '| Usuario | Contraseña |\n|---|---|\n| admin | ver gestor |',
    'Contraseña: `<CONTRASEÑA>`',
    "New-LocalUser -Name lab.operador -Password (Read-Host 'Contraseña temporal' -AsSecureString)",
    'clave: https://vault.example.com:8200/ui',
    '| Parámetro | Token |\n|---|---|\n| cabecera | Bearer |',
    'export DB_PASSWORD="$(vault read x)"',
    'PASSWORD=${DB_PASSWORD}',
    'sudo passwd usuario1',
    '| Clave | Valor |\n|---|---|\n| puerto | 8443 |',
    'Cambiar la contraseña cada 90 días: política GPO-2024',
    'mysql -u root -p',
  ];
  assert.deepEqual(
    secretos.filter(x => !findSecret(x)),
    [],
    'se escapan',
  );
  assert.deepEqual(
    legitimos.filter(x => findSecret(x)),
    [],
    'falsas alarmas',
  );
});

test('Secretos: se miran con su contexto (columna de la tabla, resto de la línea)', async () => {
  const api = fakeApi();
  const get0 = api.get;
  api.get = async (r, ...x) => {
    const d = await get0(r, ...x);
    return r === 'pages/5'
      ? {
          ...d,
          markdown:
            '## Accesos\n\n| Usuario | Contraseña |\n| --- | --- |\n| ana | ver gestor |\n\nContraseña de consola: PENDIENTE',
        }
      : d;
  };
  const w = new WriteService(api, cfg()),
    probar = op => w.proposeUpdate({page_id: 5, operations: [op]});
  await assert.rejects(probar({op: 'add_table_row', heading: 'Accesos', row: ['luis', 'Abc123!']}), {
    code: 'SECRET_DETECTED',
  });
  await assert.rejects(probar({op: 'append_to_section', heading: 'Accesos', markdown: '| luis | Abc123! |'}), {
    code: 'SECRET_DETECTED',
  });
  await assert.rejects(
    probar({op: 'add_table_row', heading: 'Accesos', row: ['Sw1tch!2026x', 'admin']}),
    {code: 'SECRET_DETECTED'},
    'en una columna que no le corresponde',
  );
  await assert.rejects(probar({op: 'replace_text', find: 'PENDIENTE', replace: 'Abc12345!'}), {
    code: 'SECRET_DETECTED',
  });
  assert.ok((await probar({op: 'add_table_row', heading: 'Accesos', row: ['luis', 'ver gestor']})).change_id);
  await assert.rejects(
    w.proposeUpdate({page_id: 5, changelog: {cambio: 'VLAN cambiada'}}),
    {code: 'INVALID'},
    'describir un cambio sin hacerlo no vale',
  );
});

test('Confirmación: si la propuesta traía id de mensaje, aplicar sin él se rechaza', async () => {
  const api = fakeApi(),
    w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}]}, undefined, 'ana', {
    mensaje: 'm1',
  });
  for (const origen of [{}, {mensaje: 'm1'}])
    await assert.rejects(w.apply({change_id: p.change_id, confirmed: true}, undefined, 'ana', origen), {
      code: 'NOT_CONFIRMED',
    });
  assert.equal(api.sent.length, 0);
  assert.equal(
    (await w.apply({change_id: p.change_id, confirmed: true}, undefined, 'ana', {mensaje: 'm2'})).aplicado,
    true,
  );
});

test('Cambiar el título de una parte no cuenta como borrarla; quitarla o cambiarle el nivel sí', async () => {
  const {analyzeChange} = await import('../src/markdown-edit.mjs');
  const md = '# Alta\n\nTexto\n\n## Paso 1\n\nx\n\n## Limpieza\n\ny\n';
  const renombrado = analyzeChange(md, md.replace('## Limpieza', '## Limpieza (con ventana)'));
  assert.equal(renombrado.destructivo, false);
  assert.deepEqual(renombrado.avisos, ['Cambia el título «Limpieza» por «Limpieza (con ventana)».']);
  assert.equal(analyzeChange(md, md.replace('# Alta', '# Alta en AD')).destructivo, false);
  assert.equal(analyzeChange(md, md.replace('## Limpieza\n\ny\n', '')).destructivo, true);
  assert.equal(analyzeChange(md, md.replace('## Limpieza', '### Limpieza')).destructivo, true);
});

test('El «Registro de cambios» firma con el nombre y el email que envía Open WebUI', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const origen = {chat: 'c1', mensaje: 'm1', nombre: 'Ana | Pérez'};
  const p = await w.proposeUpdate(
    {page_id: 5, operations: [{op: 'append', markdown: 'Nota nueva.'}], changelog: {cambio: 'Nota'}},
    undefined,
    'ana@lab.example',
    origen,
  );
  await w.apply({change_id: p.change_id, confirmed: true}, undefined, 'ana@lab.example', {...origen, mensaje: 'm2'});
  const md = api.sent[0].body.markdown;
  assert.match(md, /\| Ana \\\| Pérez \(ana@lab\.example\) \|/);
});

test('Repetir la misma propuesta en la misma conversación devuelve el mismo change_id', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const args = {page_id: 5, operations: [{op: 'append', markdown: 'Nota.'}], changelog: {cambio: 'Nota'}};
  const a = await w.proposeUpdate(args, undefined, 'ana@lab.example', {chat: 'c1', mensaje: 'm1'});
  const b = await w.proposeUpdate(args, undefined, 'ana@lab.example', {chat: 'c1', mensaje: 'm1'});
  assert.equal(b.change_id, a.change_id);
  const otra = await w.proposeUpdate(
    {...args, operations: [{op: 'append', markdown: 'Otra nota.'}]},
    undefined,
    'ana@lab.example',
    {chat: 'c1', mensaje: 'm1'},
  );
  assert.notEqual(otra.change_id, a.change_id);
});

// ---------------------------------------------------------------- Un cambio repartido en dos páginas
function dosPaginas() {
  const pages = {
    5: {id: 5, name: 'Firewall Norte', book_id: 7, revision_count: 3, markdown: MD},
    6: {id: 6, name: 'Firewall Sur', book_id: 7, revision_count: 1, markdown: MD},
  };
  const sent = [];
  return {
    pages,
    sent,
    get: async path => {
      const p = pages[path.split('/')[1]];
      if (path === 'pages') return {data: []};
      if (!p) throw new Error('ruta ' + path);
      return {...p};
    },
    send: async (m, path, body) => {
      const p = pages[path.split('/')[1]];
      sent.push({m, path, body});
      p.revision_count++;
      p.markdown = body.markdown;
      return {...p};
    },
  };
}
const cambioEn = page_id => ({
  page_id,
  operations: [{op: 'replace_text', find: 'VLAN 30: Servidores de backup', replace: 'VLAN 35: Servidores de backup'}],
  changelog: {cambio: 'VLAN 30→35', ticket: 'CHG9'},
});

test('Dos páginas: las dos propuestas siguen vivas y un solo «sí» con los dos change_id guarda las dos', async () => {
  const api = dosPaginas();
  const w = new WriteService(api, cfg());
  const a = await w.proposeUpdate(cambioEn(5), undefined, 'ana', {chat: 'c1', mensaje: 'm1'});
  const b = await w.proposeUpdate(cambioEn(6), undefined, 'ana', {chat: 'c1', mensaje: 'm1'});
  assert.deepEqual(
    w.otherPending({owner: 'ana', chat: 'c1'}, b.change_id).map(x => x.change_id),
    [a.change_id],
  );
  const r = await w.applyChanges({change_id: `${a.change_id}, ${b.change_id}`, confirmed: true}, undefined, 'ana', {
    chat: 'c1',
    mensaje: 'm2',
  });
  assert.equal(r.cambios.length, 2);
  assert.deepEqual(
    api.sent.map(x => x.path),
    ['pages/5', 'pages/6'],
  );
  assert.match(api.pages[6].markdown, /VLAN 35/);
});

test('Dos páginas: si una cambió desde la propuesta no se guarda ninguna', async () => {
  const api = dosPaginas();
  const w = new WriteService(api, cfg());
  const a = await w.proposeUpdate(cambioEn(5), undefined, 'ana');
  const b = await w.proposeUpdate(cambioEn(6), undefined, 'ana');
  api.pages[6].revision_count++; // otra persona edita la segunda página
  await assert.rejects(
    w.applyChanges({change_id: `${a.change_id},${b.change_id}`, confirmed: true}, undefined, 'ana'),
    {
      code: 'STALE',
    },
  );
  assert.equal(api.sent.length, 0);
});

test('Dos páginas: no se confirma en el mismo mensaje de la propuesta, ni propuestas de otra persona', async () => {
  const api = dosPaginas();
  const w = new WriteService(api, cfg());
  const a = await w.proposeUpdate(cambioEn(5), undefined, 'ana', {chat: 'c1', mensaje: 'm1'});
  const b = await w.proposeUpdate(cambioEn(6), undefined, 'pedro', {chat: 'c9', mensaje: 'm1'});
  await assert.rejects(
    w.applyChanges({change_id: `${a.change_id},${b.change_id}`, confirmed: true}, undefined, 'ana', {
      chat: 'c1',
      mensaje: 'm2',
    }),
  );
  const b2 = await w.proposeUpdate(cambioEn(6), undefined, 'ana', {chat: 'c1', mensaje: 'm1'});
  await assert.rejects(
    w.applyChanges({change_id: `${a.change_id},${b2.change_id}`, confirmed: true}, undefined, 'ana', {
      chat: 'c1',
      mensaje: 'm1',
    }),
    {code: 'NOT_CONFIRMED'},
  );
  assert.equal(api.sent.length, 0);
});

test('Ticket: va a la revisión de BookStack y a la auditoría; con formato fijado es obligatorio y se comprueba', async () => {
  const api = fakeApi();
  const audit = [];
  const w = new WriteService(api, cfg(), e => audit.push(e));
  const op = {op: 'add_table_row', heading: 'Reglas', row: ['130', '10.0.0.1', '10.0.0.2', '443', 'Web']};
  const p = await w.proposeUpdate({page_id: 5, operations: [op], ticket: 'OPS-142'});
  await w.apply({change_id: p.change_id, confirmed: true});
  assert.match(api.sent[0].body.changelog, /^OPS-142: /);
  assert.equal(audit.at(-1).ticket, 'OPS-142');

  const strict = new WriteService(fakeApi(), cfg({ticket_pattern: '^OPS-[0-9]+$'}));
  await assert.rejects(strict.proposeUpdate({page_id: 5, operations: [op]}), {code: 'TICKET_REQUIRED'});
  await assert.rejects(strict.proposeUpdate({page_id: 5, operations: [op], ticket: 'cambio urgente'}), {
    code: 'INVALID_TICKET',
  });
  await assert.rejects(
    strict.proposeChapter({book_id: 7, name: 'Nuevo capítulo'}),
    {code: 'TICKET_REQUIRED'},
    'también al crear capítulos',
  );
  const ok = await strict.proposeUpdate({page_id: 5, operations: [op], ticket: 'OPS-7'});
  assert.equal(ok.aplicado, false);
});

test('Cambiar la primera celda de una fila es una modificación, no un borrado', async () => {
  const md =
    '# Inventario\n\n## Máquinas\n\n| Nombre | IP |\n|---|---|\n| web-01 | 192.0.2.21 |\n| web-02 | 192.0.2.22 |\n';
  const w = new WriteService(fakeApi({md}), cfg());
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'replace_text', find: '| web-02 | 192.0.2.22 |', replace: '| web-02b | 192.0.2.29 |'}],
  });
  assert.match(p.resumen.join(' '), /modifica una fila que ya existía/);
  const borrar = new WriteService(fakeApi({md}), cfg());
  await assert.rejects(
    borrar.proposeUpdate({
      page_id: 5,
      operations: [{op: 'replace_text', find: '| web-02 | 192.0.2.22 |\n', replace: ''}],
    }),
    {code: 'ROWS_REMOVED'},
    'quitar una fila sigue siendo un borrado',
  );
});

test('Un replace_text con solo un trozo de la fila (p. ej. dos primeras celdas) también es modificación, no borrado', async () => {
  const md =
    '# Inventario\n\n## Máquinas\n\n| Nombre | IP | Rol |\n|---|---|---|\n| ntp-old-01 | 10.0.0.11 | Primario |\n| ntp-old-02 | 10.0.0.12 | Secundario |\n';
  const w = new WriteService(fakeApi({md}), cfg());
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'replace_text', find: '| ntp-old-01 | 10.0.0.11 |', replace: '| ntp-new-01 | 10.0.0.91 |'}],
  });
  assert.match(p.resumen.join(' '), /modifica una fila que ya existía/);
  const p2 = new WriteService(fakeApi({md}), cfg());
  const p2r = await p2.proposeUpdate({
    page_id: 5,
    operations: [{op: 'replace_text', find: 'ntp-old-01 | 10.0.0.11', replace: 'ntp-new-02 | 10.0.0.92'}],
  });
  assert.match(p2r.resumen.join(' '), /modifica una fila que ya existía/);
});

test('replace_text que no cambia nada se rechaza con NO_CHANGE (sin fila falsa en el registro)', async () => {
  const md = '# Inventario\n\nTexto uno.\n\n## Notas\n\n- Nota.\n';
  const w = new WriteService(fakeApi({md}), cfg());
  await assert.rejects(
    w.proposeUpdate({page_id: 5, operations: [{op: 'replace_text', find: 'Texto uno.', replace: 'Texto uno.'}]}),
    {code: 'NO_CHANGE'},
  );
});

test('Si alguien edita la página justo mientras se guarda, se detecta y se avisa', async () => {
  const api = fakeApi();
  const audit = [];
  const w = new WriteService(api, cfg(), e => audit.push(e));
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'add_table_row', heading: 'Reglas', row: ['130', '10.0.0.1', '10.0.0.2', '443', 'Web']}],
  });
  const send = api.send;
  api.send = async (...a) => {
    api.page.revision_count++; // otra edición entra entre la comprobación y el guardado
    return send(...a);
  };
  const r = await w.apply({change_id: p.change_id, confirmed: true});
  assert.match(r.aviso, /historial/);
  assert.equal(audit.at(-1).edicion_simultanea, true);
});

test('Lote de apply_change: toma todos los bloqueos a la vez y nadie puede aplicar sus propuestas entretanto', async () => {
  const api = fakeApi();
  const w = new WriteService(api, cfg());
  const op = row => ({op: 'add_table_row', heading: 'Reglas', row: [row, '10.0.0.1', '10.0.0.2', '443', 'Web']});
  const a = await w.proposeUpdate({page_id: 5, operations: [op('140')]});
  const n = await w.proposeNewPage({book_id: 7, name: 'Página nueva', markdown: '# Hola\n\nTexto.'});
  const lote = w.applyChanges({change_id: `${a.change_id},${n.change_id}`, confirmed: true});
  await assert.rejects(w.apply({change_id: a.change_id, confirmed: true}), {code: 'BUSY'});
  const r = await lote;
  assert.equal(r.cambios.length, 2);
});

test('replace_text que sustituye una tabla entera sigue contando como borrado de filas', async () => {
  const md =
    '# Inventario\n\n## Máquinas\n\n| Nombre | IP |\n|---|---|\n| web-01 | 192.0.2.21 |\n| web-02 | 192.0.2.22 |\n';
  const w = new WriteService(fakeApi({md}), cfg());
  await assert.rejects(
    w.proposeUpdate({
      page_id: 5,
      operations: [
        {
          op: 'replace_text',
          find: '| web-01 | 192.0.2.21 |\n| web-02 | 192.0.2.22 |',
          replace: '| app-01 | 192.0.2.40 |\n| app-02 | 192.0.2.41 |',
        },
      ],
    }),
    {code: 'ROWS_REMOVED'},
  );
});

test('Página nueva: un «Registro de cambios» escrito por el modelo se sustituye por el del servidor', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const md =
    '# Rotar logs\n\n## Probar\n\n```bash\nsudo logrotate -d /etc/logrotate.conf\n```\n\n## Registro de cambios\n\n| Fecha | Autor | Ticket | Cambio |\n|---|---|---|---|\n| 2020-01-01 | Inventado | - | Alta |\n';
  const p = await w.proposeNewPage({book_id: 7, name: 'Rotar logs', markdown: md}, undefined, 'ana@example.com');
  assert.ok(p.nota_registro);
  assert.equal((p.contenido.match(/## Registro de cambios/g) ?? []).length, 1);
  assert.doesNotMatch(p.contenido, /Inventado|2020-01-01/);
  assert.match(p.contenido, /logrotate -d/);
});

test('Ticket: el patrón tiene que cumplirse con el ticket entero', async () => {
  const w = new WriteService(fakeApi(), cfg({ticket_pattern: 'OPS-[0-9]+'}));
  assert.equal(w.checkTicket('OPS-7'), 'OPS-7');
  assert.throws(() => w.checkTicket('texto OPS-7 falso'), {code: 'INVALID_TICKET'});
});

test('Formulario del cliente: la persona acepta en el mismo mensaje y queda anotado; el texto lo pone el servidor', async () => {
  const api = apiAltas(),
    log = [];
  const w = new WriteService(api, cfg(), e => log.push(e));
  const origin = {mensaje: 'm1', chat: 'c1'};
  const {change_id} = await w.proposeNewPage(
    {...alta, chapter_name: 'WiFi', create_chapter: true},
    undefined,
    'ana@x',
    origin,
  );
  assert.match(
    await w.describeForConfirmation(change_id, 'ana@x'),
    /Página nueva «Página nueva» en .*«WiFi» \(capítulo nuevo\)/,
  );
  await assert.rejects(w.describeForConfirmation(change_id, 'otro@x'), {code: 'ACCESS_DENIED'});
  await assert.rejects(w.applyChanges({change_id, confirmed: true}, undefined, 'ana@x', origin), {
    code: 'NOT_CONFIRMED',
  });
  const r = await w.applyChanges({change_id, confirmed: true}, undefined, 'ana@x', {...origin, verificada: true});
  assert.equal(r.aplicado, true);
  assert.ok(log.every(e => e.confirmacion === 'formulario del cliente'));
});

test('Formulario de una modificación: dice en palabras qué cambia, no el nombre interno de la operación', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const r = await w.proposeUpdate({
    changelog: {cambio: 'Nota', ticket: 'CHG1'},
    page_id: 5,
    operations: [
      {op: 'append_to_section', heading: 'Reglas', markdown: 'Nota: revisar en enero.', formato_libre: true},
    ],
  });
  const text = await w.describeForConfirmation(r.change_id, null);
  assert.match(text, /Añade en la sección «Reglas»: «.*revisar en enero/);
  assert.doesNotMatch(text, /append_to_section|registro_de_cambios/);
});

test('Capturas: las que no existen en BookStack quedan marcadas como pendientes; las reales no se tocan', async () => {
  const real = '/uploads/images/gallery/2026-12/real.png';
  const api = fakeApi({md: MD.replace('- VLAN 40: Gestión', '- VLAN 40: Gestión\n\n![vieja](../antigua.png)')});
  const get = api.get;
  const asked = [];
  let galleryDown = false;
  api.get = async (path, q) => {
    if (path !== 'image-gallery') return get(path, q);
    if (galleryDown) throw new Error('caída');
    asked.push(q['filter[path]']);
    return {data: q['filter[path]'] === real ? [{id: 1}] : []};
  };
  const w = new WriteService(api, cfg());
  const md = [
    '![Red de la VM](../images/red.png)',
    `![ok](https://wiki.test/uploads/images/gallery/2026-12/scaled-1680-/real.png "t")`,
    '![inventada](https://wiki.test/uploads/images/gallery/2026-12/no.png)',
    '![fuera](https://otro.test/a.png)',
    '<img src="captura" alt="Resumen">',
    'Se escribe `![x](y.png)` así.',
    '```',
    '![codigo](z.png)',
    '```',
  ].join('\n\n');
  const p = await w.proposeNewPage({book_id: 7, name: 'Guía con capturas', markdown: md, attached_images: 3});
  // Más huecos que capturas adjuntas: se rechaza, también si el modelo escribe la marca a mano.
  for (const markdown of [md, '*(Captura pendiente: a)*'])
    await assert.rejects(w.proposeNewPage({book_id: 7, name: 'Guía de más', markdown}), {code: 'TOO_MANY_IMAGES'});
  assert.deepEqual(p.capturas_pendientes, ['Red de la VM', 'inventada', 'Resumen']);
  assert.match(p.aviso_capturas, /no se pueden subir desde aquí/);
  assert.match(p.contenido, /\*\(Captura pendiente: Red de la VM\)\*/);
  assert.doesNotMatch(p.contenido, /red\.png|no\.png/);
  for (const kept of ['scaled-1680-/real.png "t")', 'otro.test/a.png', '`![x](y.png)`', '![codigo](z.png)'])
    assert.ok(p.contenido.includes(kept), kept);
  assert.deepEqual([...new Set(asked)], [real, '/uploads/images/gallery/2026-12/no.png']);

  // En una actualización: la imagen que ya estaba se conserva; la nueva se marca, también en una fila de tabla.
  const u = await w.proposeUpdate({
    page_id: 5,
    attached_images: 2,
    operations: [
      {op: 'replace_text', find: '![vieja](../antigua.png)', replace: '![vieja](../antigua.png) ![a|b](Gestión)'},
      {op: 'add_table_row', heading: 'Reglas', row: ['200', 'a', 'b', '22', '![fila](f.png)']},
    ],
  });
  assert.deepEqual(u.capturas_pendientes, ['ab', 'fila']);
  await w.apply({change_id: u.change_id, confirmed: true});
  const saved = api.sent.at(-1).body.markdown;
  assert.ok(saved.includes('![vieja](../antigua.png) *(Captura pendiente: ab)*'));
  assert.ok(saved.includes('| *(Captura pendiente: fila)* |'));

  // Si la galería no responde no se sabe si existe: no se cambia nada.
  galleryDown = true;
  const q = await w.proposeNewPage({book_id: 7, name: 'Otra guía', markdown: `![r](${real})`});
  assert.equal(q.capturas_pendientes, undefined);
});

test('Añadir una fila cuya primera celda ya existe: se permite, pero la propuesta avisa', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const propose = (op, row) =>
    w.proposeUpdate({
      page_id: 5,
      operations: [
        op === 'fila'
          ? {op: 'add_table_row', heading: 'Reglas', row}
          : {op: 'append_to_section', heading: 'Reglas', markdown: `| ${row.join(' | ')} |`},
      ],
    });
  for (const op of ['fila', 'texto']) {
    const p = await propose(op, ['100', 'a', 'b', '22', 'x']);
    assert.ok(p.change_id);
    assert.match(p.resumen.join(), /ya tenía una fila que empieza igual, «\| 100 \|.*Proxy/);
    assert.doesNotMatch((await propose(op, ['200', 'a', 'b', '22', 'x'])).resumen.join(), /empieza igual/);
  }
  // La cabecera no cuenta como fila.
  assert.doesNotMatch((await propose('fila', ['Nº', 'a', 'b', '22', 'x'])).resumen.join(), /empieza igual/);
});

test('Añadir a una sección con subapartados: avisa de dónde cae y al_principio lo pone bajo el título', async () => {
  const md =
    '# Equipos\n\n## SW-24\n\n- IP: 10.0.0.1\n\n### VLAN\n\n| VLAN | Uso |\n|---|---|\n| 20 | Voz |\n\n### Reinicio\n\nshutdown\n\n## SW-25\n\nOtro\n';
  const w = new WriteService(fakeApi({md}), cfg());
  const propose = extra =>
    w.proposeUpdate({
      page_id: 5,
      operations: [{op: 'append_to_section', heading: 'SW-24', markdown: '**Retirado.**', ...extra}],
    });
  const end = await propose({formato_libre: true});
  assert.match(end.resumen.join(), /dentro de su subapartado «Reinicio».*al_principio=true/);
  const top = await propose({al_principio: true});
  assert.doesNotMatch(top.resumen.join(), /subapartado/);
  assert.match(top.cambios[0].despues, /^## SW-24\n\n\*\*Retirado\.\*\*\n\n- IP: 10\.0\.0\.1/);
  assert.doesNotMatch(top.cambios[0].despues, /SW-25/);
  await assert.rejects(propose({}), {code: 'USE_TABLE_ROW'});
});

test('Contenido activo: no se guarda código que se ejecute en el navegador, salvo como ejemplo', async () => {
  const w = new WriteService(fakeApi(), cfg());
  const proponer = markdown =>
    w.proposeUpdate({page_id: 5, operations: [{op: 'append', markdown}], changelog: {cambio: 'Prueba'}}, undefined);
  for (const malo of [
    '<script>alert(1)</script>',
    '<SCRIPT src=x>',
    '<svg/onload=alert(1)>',
    '<a href="#" onclick = "x()">a</a>',
    '[a](javascript:alert(1))',
    '[a](java&#115;cript:alert(1))',
    '[a](javascript&colon;alert(1))',
    '[a]( <vbscript:x>)',
    '<a href=" JavaScript:x">a</a>',
    '[a](data:text/html;base64,PHM+)',
    '[a]: javascript:alert(1)',
  ])
    await assert.rejects(proponer(malo), {code: 'ACTIVE_CONTENT'}, malo);
  for (const bueno of [
    '```html\n<script src="app.js"></script>\n```',
    'Quita la etiqueta `<script>` de la plantilla.',
    'Parámetro --online=1 y condición a < b, con conexion = "x".',
    'Nginx: `location /javascript:` no existe. Usa JavaScript: es más fácil.',
    '<details><summary>Ver</summary>\n\nTexto\n\n</details>',
    'Servidor <nombre-del-servidor> con option=1',
  ])
    assert.equal((await proponer(bueno)).aplicado, false, bueno);
  await assert.rejects(w.proposeNewPage({book_id: 7, name: 'Página rara', markdown: '<script>x</script>'}), {
    code: 'ACTIVE_CONTENT',
  });
  // Una página que ya lo tenía se puede seguir editando.
  const v = new WriteService(fakeApi({md: MD + '\n<script>viejo</script>\n'}), cfg());
  const p = await v.proposeUpdate(
    {page_id: 5, operations: [{op: 'append', markdown: 'Nota'}], changelog: {cambio: 'Nota'}},
    undefined,
  );
  assert.equal(p.aplicado, false);
  const t = performance.now();
  await proponer('<a'.repeat(1500) + ' '.repeat(1500) + '](' + ' '.repeat(1000)).catch(() => {});
  assert.ok(performance.now() - t < 200, 'sin bloqueos con texto hostil');
});

const PASOS = `# Certificado

## Antes de empezar

Avisa al equipo.

## Paso 1. Clave

\`\`\`
openssl genrsa -out web.key 2048
\`\`\`

## Paso 2. Portal

![Portal](http://w/uploads/images/gallery/portal.png)

## Paso 3. Aplicar

\`\`\`
service nginx restart
\`\`\`

## Marcha atrás

Vuelve a la carpeta anterior.

## Registro de cambios

| Fecha | Autor | Ticket | Cambio | Cómo deshacerlo |
|---|---|---|---|---|
| 2026-10-01 | Ana | - | Alta | - |
`;

test('Editor visual: también avisa de las demás páginas que siguen con las órdenes que se quitan', async () => {
  const api = fakeApi({md: ''});
  api.page.html =
    '<h2>Aplicar</h2><p>Reinicia el servicio y comprueba la web.</p><pre><code>service nginx restart</code></pre><h2>Contacto</h2><p>El equipo de sistemas.</p>';
  const index = {
    upsertPage() {},
    pagesWith: (textos, id) => {
      assert.equal(id, 5);
      assert.deepEqual(textos, ['service nginx restart']);
      return [{id: 8, nombre: 'Otra', libro: 'Web', textos}];
    },
  };
  const w = new WriteService(api, cfg(), () => {}, {index: null});
  w.index = index;
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [{op: 'replace_text', find: 'service nginx restart', replace: 'systemctl reload nginx'}],
  });
  assert.equal(p.formato, 'html');
  assert.equal(p.tambien_en.paginas[0].url, 'https://wiki.test/link/8');
});

test('Procedimiento obsoleto por otro más corto: se cambia de una vez, conserva lo demás y dice qué se pierde', async () => {
  const api = fakeApi({md: PASOS});
  const index = {
    upsertPage() {},
    pagesWith: (textos, id) => {
      assert.equal(id, 5);
      assert.deepEqual(textos, ['openssl genrsa -out web.key 2048', 'service nginx restart']);
      return [{id: 8, nombre: 'Otra', libro: 'Web', textos: ['service nginx restart']}];
    },
  };
  const w = new WriteService(api, cfg(), () => {}, {index: null});
  w.index = index;
  const nuevo =
    '## Paso 1. Pedirlo\n\n```\nstep ca certificate web web.crt web.key\n```\n\n## Paso 2. Aplicar\n\n```\nsystemctl reload nginx\n```';
  const cambio = {
    page_id: 5,
    operations: [{op: 'replace_section', heading: 'Paso 1. Clave', hasta: 'Paso 3. Aplicar', markdown: nuevo}],
  };
  const p = await w.proposeUpdate(cambio);
  assert.match(p.resumen.join(' '), /Desaparecen 1 apartado.*Paso 3/);
  assert.match(p.resumen.join(' '), /Quita 1 captura.*«Portal»/);
  assert.equal(p.tambien_en.paginas[0].url, 'https://wiki.test/link/8');
  const form = await w.describeForConfirmation(p.change_id, null).catch(() => '');
  assert.match(form, /Desaparecen 1 apartado/, 'la persona lo ve en el formulario');
  await w.applyChanges({change_id: p.change_id, confirmed: true});
  const md = api.page.markdown;
  assert.ok(md.includes('Avisa al equipo.') && md.includes('## Marcha atrás') && md.includes('2026-10-01'));
  assert.ok(md.includes('step ca certificate') && !md.includes('genrsa') && !md.includes('Paso 3'));
  assert.equal(md.match(/^## Paso/gm).length, 2);
});

test('Sustituir un tramo no sirve para vaciarlo, ni para pisar el registro, ni con los apartados al revés', async () => {
  const w = () => new WriteService(fakeApi({md: PASOS}), cfg());
  const op = (heading, hasta, markdown) =>
    w().proposeUpdate({page_id: 5, operations: [{op: 'replace_section', heading, hasta, markdown}]});
  await assert.rejects(op('Antes de empezar', 'Marcha atrás', 'Retirado.'), {code: 'DESTRUCTIVE'});
  await assert.rejects(op('Marcha atrás', 'Registro de cambios', 'a\n\nb\n\nc'), {code: 'USE_CHANGELOG'});
  await assert.rejects(op('Paso 3. Aplicar', 'Paso 1. Clave', 'a\n\nb\n\nc'), {code: 'INVALID'});
  await assert.rejects(op('Paso 1. Clave', 'Paso 9', 'a'), {code: 'SECTION_NOT_FOUND'});
});

test('Formulario: enseña el aviso del asistente, el salto en los pasos y, en una página nueva, sus apartados', async () => {
  const api = fakeApi({md: PASOS});
  const w = new WriteService(api, cfg());
  const p = await w.proposeUpdate({
    page_id: 5,
    operations: [
      {
        op: 'replace_section',
        heading: 'Paso 1. Clave',
        hasta: 'Paso 2. Portal',
        markdown: '## Paso 1. Pedirlo\n\nPídelo.\n\nGuárdalo.\n\nRevísalo.',
      },
    ],
    summary: 'El certificado se pide por línea de comandos',
    aviso_persona: 'El nuevo usa restart y la página dice\nque siempre reload.',
  });
  assert.match(p.resumen.join(' '), /«Paso 1» y después «Paso 3»/);
  let form = await w.describeForConfirmation(p.change_id, null);
  assert.match(form, /numeración/);
  assert.match(form, /Aviso del asistente: El nuevo usa restart y la página dice que siempre reload\./);
  assert.match(p.cambios.find(c => c.operacion === 'registro_de_cambios').despues, /se pide por línea de comandos/);
  const n = await w.proposeNewPage({
    book_id: 7,
    name: 'Copias de móviles',
    markdown: '## Requisitos\n\nx\n\n## Pasos\n\ny',
    aviso_persona: 'Va aquí porque es el único libro de redes.',
  });
  form = await w.describeForConfirmation(n.change_id, null);
  assert.match(form, /apartados «Requisitos», «Pasos»/);
  assert.match(form, /único libro de redes/);
  await assert.rejects(
    w.proposeNewPage({book_id: 7, name: 'Otra cosa', markdown: 'x', aviso_persona: 'password: Sup3rS3creta!2026'}),
    {code: 'SECRET_DETECTED'},
  );
});

test('Deshacer: vuelve al texto, título, etiquetas y sitio anteriores; solo la misma persona y si nadie tocó la página', async () => {
  const api = fakeApi();
  api.page.chapter_id = null;
  const w = new WriteService(api, cfg());
  const yo = 'ana@x.es';
  await assert.rejects(w.proposeUndo({page_id: 5}, undefined, yo), {code: 'NOTHING_TO_UNDO'});
  const cambio = () =>
    w.proposeUpdate(
      {
        page_id: 5,
        operations: [{op: 'replace_text', find: 'VLAN 40: Gestión', replace: 'VLAN 41: Gestión'}],
        tags: {estado: 'nuevo'},
        changelog: {cambio: 'VLAN 40 a 41'},
      },
      undefined,
      yo,
    );
  await w.applyChanges({change_id: (await cambio()).change_id, confirmed: true}, undefined, yo);
  assert.match(api.page.markdown, /VLAN 41/);
  await assert.rejects(w.proposeUndo({page_id: 5}, undefined, 'otra@x.es'), {code: 'NOTHING_TO_UNDO'});
  const d = await w.proposeUndo({page_id: 5}, undefined, yo);
  assert.equal(d.aplicado, false, 'también se confirma');
  assert.match(await w.describeForConfirmation(d.change_id, yo), /Se deshace: «VLAN 40 a 41»/);
  await w.applyChanges({change_id: d.change_id, confirmed: true}, undefined, yo);
  assert.match(api.page.markdown, /VLAN 40: Gestión/);
  assert.doesNotMatch(api.page.markdown, /VLAN 41/);
  assert.match(api.page.markdown, /Deshecho el cambio anterior: VLAN 40 a 41/);
  assert.deepEqual(api.sent.at(-1).body.tags, [{name: 'revisión', value: '2026-10-01'}]);
  // Otra edición posterior: no se pisa.
  await w.applyChanges({change_id: (await cambio()).change_id, confirmed: true}, undefined, yo);
  api.page.revision_count++;
  await assert.rejects(w.proposeUndo({page_id: 5}, undefined, yo), {code: 'STALE'});
});

test('Corregir una propuesta conserva lo anterior; si se iba a perder, se dice una vez', async () => {
  const api = fakeApi({md: PASOS});
  const w = new WriteService(api, cfg());
  const yo = 'ana@x.es';
  const en = mensaje => ({chat: 'c1', mensaje});
  const op = (heading, markdown) => ({op: 'replace_section', heading, markdown});
  const p1 = await w.proposeUpdate(
    {
      page_id: 5,
      operations: [op('Paso 1. Clave', 'Clave ECDSA.'), op('Paso 2. Portal', 'Pedir con step.')],
      tags: {ca: 'nueva'},
      changelog: {ticket: 'CHG1'},
    },
    undefined,
    yo,
    en('m1'),
  );
  const ajuste = {page_id: 5, operations: [op('Paso 2. Portal', 'Pedir con step. Dura 90 días.')]};
  await assert.rejects(
    w.proposeUpdate(ajuste, undefined, yo, en('m2')),
    e =>
      e.code === 'PREVIOUS_CHANGES_LOST' &&
      /«Paso 1\. Clave»/.test(e.message) &&
      !/Paso 2/.test(e.message) &&
      e.message.includes(p1.change_id),
  );
  const p2 = await w.proposeUpdate({...ajuste, corrige: p1.change_id}, undefined, yo, en('m2'));
  await w.applyChanges({change_id: p2.change_id, confirmed: true}, undefined, yo, en('m3'));
  assert.match(api.page.markdown, /Clave ECDSA\./);
  assert.match(api.page.markdown, /Dura 90 días\./);
  assert.match(api.page.markdown, /CHG1/);
  assert.ok(api.sent.at(-1).body.tags.some(t => t.name === 'ca'));
  assert.equal(api.page.markdown.match(/CHG1/g).length, 1, 'una sola fila en el registro');
  await assert.rejects(w.proposeUpdate({...ajuste, corrige: p1.change_id}, undefined, yo, en('m4')), {code: 'INVALID'});
});

test('Corregir una propuesta: si la persona de verdad quiere solo una parte, se respeta', async () => {
  const w = new WriteService(fakeApi({md: PASOS}), cfg());
  const yo = 'ana@x.es';
  const o = {chat: 'c1', mensaje: 'm2'};
  const op = (heading, markdown) => ({op: 'replace_section', heading, markdown});
  await w.proposeUpdate(
    {page_id: 5, operations: [op('Paso 1. Clave', 'A.'), op('Paso 2. Portal', 'B.')]},
    undefined,
    yo,
    {chat: 'c1', mensaje: 'm1'},
  );
  const solo = {page_id: 5, operations: [op('Paso 1. Clave', 'A.')]};
  await assert.rejects(w.proposeUpdate(solo, undefined, yo, o), {code: 'PREVIOUS_CHANGES_LOST'});
  assert.match((await w.proposeUpdate(solo, undefined, yo, o)).ya_no_incluye, /«Paso 2\. Portal»/);
  // Otra persona u otro chat no tienen nada que perder.
  assert.equal((await w.proposeUpdate(solo, undefined, 'luis@x.es', o)).aplicado, false);
});

test('Pasos repetidos o desordenados: se señala una vez y, si se insiste, queda avisado para la persona', async () => {
  const w = new WriteService(
    fakeApi({md: '## Paso 1. Clave\n\nA.\n\n## Paso 2. Pedir\n\nB.\n\n## Paso 3. Comprobar\n\nC.\n'}),
    cfg(),
  );
  const yo = 'ana@x.es',
    o = {chat: 'c1', mensaje: 'm1'};
  const mal = {
    page_id: 5,
    operations: [
      {
        op: 'replace_section',
        heading: 'Paso 1. Clave',
        hasta: 'Paso 2. Pedir',
        markdown:
          '## Paso 1. Clave\n\nA2.\n\n## Paso 2. Pedir\n\nB2.\n\n## Paso 3. Instalar\n\nX.\n\n## Paso 4. Comprobar\n\nC2.',
      },
    ],
  };
  await assert.rejects(
    w.proposeUpdate(mal, undefined, yo, o),
    e => e.code === 'STEPS_REPEATED' && /Paso 4\. Comprobar.*Paso 3\. Comprobar/.test(e.message),
  );
  assert.match(JSON.stringify(await w.proposeUpdate(mal, undefined, yo, o)), /Quedan pasos repetidos/);
  const bien = structuredClone(mal);
  bien.operations[0].hasta = 'Paso 3. Comprobar';
  assert.doesNotMatch(
    JSON.stringify(await w.proposeUpdate(bien, undefined, yo, {chat: 'c2', mensaje: 'm1'})),
    /Quedan pasos/,
  );
  // Dos procedimientos en una página pueden repetir títulos: cada uno empieza en el paso 1.
  const dos = {
    page_id: 5,
    operations: [{op: 'append', markdown: '## Paso 1. Clave\n\nOtro.\n\n## Paso 2. Pedir\n\nOtro.'}],
  };
  assert.equal((await w.proposeUpdate(dos, undefined, yo, {chat: 'c3', mensaje: 'm1'})).aplicado, false);
});

test('Propuestas: nadie agota las de los demás; al pasar de 20 caduca la más antigua de esa persona', async () => {
  const api = fakeApi();
  const g0 = api.get;
  api.get = async (path, q) => (path === 'search' ? {data: []} : g0(path, q));
  const w = new WriteService(api, cfg());
  const ana = await w.proposeNewPage({book_id: 7, name: 'De Ana', markdown: 'x'}, undefined, 'ana@x.es');
  for (let i = 0; i < 230; i++)
    await w.proposeNewPage({book_id: 7, name: `Página número ${i}`, markdown: 'x'}, undefined, 'bucle@x.es');
  assert.equal(w.pending.size, 21);
  assert.ok(w.pending.has(ana.change_id));
});

test('Confirmar más de cinco cambios se rechaza antes de enseñar el formulario', async () => {
  const w = new WriteService(fakeApi(), cfg());
  await assert.rejects(w.describeForConfirmation('a,b,c,d,e,f', 'ana@x.es'), {code: 'INVALID'});
});
