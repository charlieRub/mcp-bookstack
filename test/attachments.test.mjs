import test from 'node:test';
import assert from 'node:assert/strict';
import {Attachments} from '../src/attachments.mjs';
import {createProposalStore} from '../src/proposal-store.mjs';
import {WriteService} from '../src/write.mjs';
import {cleanImage} from '../src/clean-image.mjs';
import {config} from './helpers.mjs';
import {JPEG, makePng, pngChunk} from './image-fixtures.mjs';

const png = (n, w = 4) => makePng(n, {w});
const ana = {owner: 'ana@x.es', chat: 'c1'};

test('Adjuntos: numera por chat, no repite, aísla personas y chats, caduca y respeta la memoria', async () => {
  let now = 0;
  const size = (await cleanImage(png(1))).data.length;
  const a = new Attachments({maxTotal: size * 2 + 20, ttl: 1000, now: () => now});
  assert.equal(await a.add(ana, png(1)), 1);
  assert.equal(await a.add(ana, png(2)), 2);
  assert.equal(await a.add(ana, png(1)), 1, 'la misma imagen conserva su número');
  assert.equal(a.list({owner: 'luis@x.es', chat: 'c1'}).length, 0);
  assert.equal(a.list({owner: 'ana@x.es', chat: 'c2'}).length, 0);
  assert.equal(a.list({owner: 'ana@x.es'}).length, 0);
  await assert.rejects(a.add({owner: 'ana@x.es'}, png(1)), {code: 'INVALID'});
  await assert.rejects(a.add(ana, Buffer.from('<svg onload=alert(1)>')), {code: 'UNSUPPORTED_IMAGE'});
  await a.add({owner: 'luis@x.es', chat: 'z'}, png(3));
  assert.equal(a.list(ana).length, 0, 'sin sitio se va el chat más antiguo');
  now = 5000;
  assert.equal(a.list({owner: 'luis@x.es', chat: 'z'}).length, 0);
  assert.equal(a.bytes, 0);
});

test('Limpieza: del archivo original no queda nada que no sea la imagen', async () => {
  const text = Buffer.from('Comment\0<?php system($_GET[0]); ?><script>alert(1)</script>');
  const dirty = makePng(7, {
    extra: [
      pngChunk('tEXt', text),
      pngChunk('eXIf', Buffer.from('GPS-SECRETO')),
      pngChunk('gAMA', Buffer.from([0, 0, 177, 143])),
    ],
    tail: Buffer.from('PK\x03\x04<html><script>fetch("//malo")</script>'),
  });
  const c = await cleanImage(dirty);
  assert.equal(c.type, 'image/png');
  assert.doesNotMatch(c.data.toString('latin1'), /php|script|SECRETO|PK|tEXt|eXIf/);
  assert.match(c.data.toString('latin1'), /gAMA/);
  assert.deepEqual((await cleanImage(c.data)).data, c.data, 'limpiar dos veces da lo mismo');
  const j = await cleanImage(Buffer.concat([JPEG, Buffer.from('<?php echo 1; ?>')]));
  assert.equal(j.type, 'image/jpeg');
  assert.match(JPEG.toString('latin1'), /SECRETO/);
  assert.doesNotMatch(j.data.toString('latin1'), /SECRETO|php|Exif/);
  assert.deepEqual([...j.data.subarray(-2)], [0xff, 0xd9]);
});

test('Limpieza: rechaza bombas, archivos cortados, bloques raros y lo que no es una imagen', async () => {
  const no = async (buf, why) => assert.rejects(cleanImage(buf), {code: 'UNSUPPORTED_IMAGE'}, why);
  const good = makePng(1);
  const broken = Buffer.from(good);
  broken[45] ^= 1;
  await no(broken, 'suma de control');
  await no(good.subarray(0, 60), 'cortado');
  await no(makePng(1, {w: 16000, h: 16000, raw: Buffer.alloc(10)}), 'bomba por tamaño declarado');
  await no(makePng(1, {raw: Buffer.alloc(5_000_000)}), 'bomba: más píxeles de los declarados');
  await no(makePng(1, {raw: Buffer.alloc(20)}), 'faltan píxeles');
  await no(makePng(1, {w: 0}), 'sin tamaño');
  await no(makePng(1, {extra: [pngChunk('ABCD', Buffer.from('x'))]}), 'bloque crítico desconocido');
  await no(JPEG.subarray(0, 200), 'JPEG cortado');
  for (const x of [
    'GIF89a....',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    '%PDF-1.7',
    'MZ',
    '',
    'RIFF....WEBPVP8 ',
    '\x89PNG\r\n\x1a\n',
    '\xff\xd8',
    '\xff\xd8\xff\xd9',
  ])
    await no(Buffer.from(x, 'latin1'), x);
  // Cambiar o cortar cualquier byte nunca cuelga ni provoca otro tipo de error.
  for (const src of [good, JPEG])
    for (let i = 0; i < src.length; i++)
      for (const v of [Buffer.from(src).fill(src[i] ^ 0xff, i, i + 1), src.subarray(0, i)])
        await cleanImage(v).catch(e => assert.equal(e.code, 'UNSUPPORTED_IMAGE', `byte ${i}`));
});

function bookstack({fail = () => false} = {}) {
  const page = {
    id: 5,
    name: 'Guía',
    book_id: 7,
    revision_count: 1,
    markdown: '## Pasos\n\nUno.\n\n## Notas\n\nx',
    tags: [],
  };
  const log = [];
  return {
    page,
    log,
    get: async path => {
      if (path === 'pages/5') return {...page};
      if (path === 'pages' || path === 'search') return {data: []};
      throw new Error('ruta ' + path);
    },
    uploadImage: async x => {
      log.push(['imagen', x.page_id, x.name]);
      if (fail(x)) throw Object.assign(new Error('no'), {code: 'ACCESS_DENIED'});
      return {id: 9, url: `https://wiki.test/uploads/images/gallery/2026-12/${x.name.replace(/\W/g, '')}.png`};
    },
    send: async (m, path, body) => {
      log.push([m, path, body.markdown]);
      page.revision_count++;
      return {...page, id: path === 'pages' ? 99 : 5, markdown: body.markdown};
    },
  };
}
const service = async api => {
  const store = createProposalStore();
  const w = new WriteService(
    api,
    config('https://wiki.test', {write_enabled: true, write_books: [7], write_author: 'T'}),
    () => {},
    {store},
  );
  await store.attachments.add(ana, png(1));
  await store.attachments.add(ana, png(2));
  return w;
};
const origin = {chat: 'c1'};

test('Capturas del chat: no se sube nada al proponer; al aceptar van a su paso', async () => {
  const api = bookstack();
  const w = await service(api);
  const p = await w.proposeUpdate(
    {page_id: 5, operations: [{op: 'append_to_section', heading: 'Pasos', markdown: 'Dos.\n\n![Panel](adjunto:2)'}]},
    undefined,
    ana.owner,
    origin,
  );
  assert.equal(api.log.length, 0, 'proponer no sube nada');
  assert.deepEqual(p.capturas_del_chat, ['adjunto:2: Panel']);
  assert.match(p.capturas_sin_usar, /adjunto:1/);
  assert.match(await w.describeForConfirmation(p.change_id, ana.owner), /Sube 1 captura\(s\) del chat: «Panel»/);
  const r = await w.applyChanges({change_id: p.change_id, confirmed: true}, undefined, ana.owner, origin);
  assert.equal(r.capturas_subidas, 1);
  assert.deepEqual(api.log[0], ['imagen', 5, 'Panel']);
  assert.match(
    api.log[1][2],
    /Dos\.\n\n!\[Panel\]\(https:\/\/wiki\.test\/uploads\/images\/gallery\/2026-12\/Panel\.png\)\n\n## Notas/,
  );
});

test('Capturas del chat: en una página nueva se crea, se suben y se colocan; si una falla, se guarda el texto y se dice', async () => {
  const nueva = {book_id: 7, name: 'Nueva', markdown: '## A\n\n![Uno](adjunto:1)\n\n## B\n\n![Dos](adjunto:2)'};
  const api = bookstack({fail: x => x.name === 'Dos'});
  const w = await service(api);
  const p = await w.proposeNewPage(nueva, undefined, ana.owner, origin);
  const r = await w.applyChanges({change_id: p.change_id, confirmed: true}, undefined, ana.owner, origin);
  assert.deepEqual(
    api.log.map(x => x.slice(0, 2)),
    [
      ['POST', 'pages'],
      ['imagen', 99],
      ['imagen', 99],
      ['PUT', 'pages/99'],
    ],
  );
  assert.doesNotMatch(api.log.map(x => x[2]).join(), /adjunto:/, 'nunca se guarda la referencia interna');
  assert.match(api.log[3][2], /!\[Uno\]\(https:/);
  assert.match(api.log[3][2], /\*\(Captura pendiente: Dos\)\*/);
  assert.equal(r.aplicado, true);
  assert.equal(r.capturas_subidas, 1);
  assert.match(r.aviso_capturas, /falta el permiso de crear imágenes/);
});

test('Capturas del chat: nadie usa las de otra persona, y un número que no existe se explica', async () => {
  const w = await service(bookstack());
  const change = n => ({
    page_id: 5,
    operations: [{op: 'append_to_section', heading: 'Pasos', markdown: `![x](adjunto:${n})`}],
  });
  await assert.rejects(
    w.proposeUpdate(change(7), undefined, ana.owner, origin),
    e => e.code === 'UNKNOWN_ATTACHMENT' && /adjunto:2/.test(e.message),
  );
  await assert.rejects(w.proposeUpdate(change(1), undefined, 'luis@x.es', origin), {code: 'UNKNOWN_ATTACHMENT'});
  await assert.rejects(w.proposeUpdate(change(1), undefined, ana.owner, {chat: 'otro'}), {code: 'UNKNOWN_ATTACHMENT'});
});

test('Capturas del chat: si el modelo deja un hueco habiendo capturas, se le dice una vez; si insiste, se respeta', async () => {
  const w = await service(bookstack());
  const args = {
    page_id: 5,
    attached_images: 1,
    operations: [{op: 'append_to_section', heading: 'Pasos', markdown: '![Panel](captura)'}],
  };
  const o = {chat: 'c1', mensaje: 'm1'};
  await assert.rejects(
    w.proposeUpdate(args, undefined, ana.owner, o),
    e => e.code === 'USE_ATTACHMENT' && /adjunto:1, adjunto:2/.test(e.message),
  );
  const p = await w.proposeUpdate(args, undefined, ana.owner, o);
  assert.deepEqual(p.capturas_pendientes, ['Panel']);
  assert.match(p.capturas_sin_usar, /adjunto:1, adjunto:2/);
  const otro = await w.proposeUpdate(args, undefined, 'luis@x.es', {chat: 'z', mensaje: 'm'});
  assert.deepEqual(otro.capturas_pendientes, ['Panel'], 'sin capturas en el chat, como siempre');
});

test('Capturas: un solo chat no llena la memoria ni echa las capturas de los demás', async () => {
  const uno = png(1, 40);
  const peso = (await cleanImage(uno)).data.length;
  const a = new Attachments({maxTotal: peso * 10, maxChat: Math.ceil(peso * 2.5)});
  await a.add({owner: 'luis', chat: 'c'}, uno);
  let entran = 0;
  for (let i = 2; i < 12; i++)
    await a.add({owner: 'ana', chat: 'c'}, png(i, 40)).then(
      () => entran++,
      e => assert.equal(e.code, 'TOO_MANY_IMAGES'),
    );
  assert.ok(entran >= 1 && entran <= 3, `entran ${entran}`);
  assert.equal(a.list({owner: 'luis', chat: 'c'}).length, 1);
});
