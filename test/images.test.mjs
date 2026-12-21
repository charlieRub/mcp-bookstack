import test from 'node:test';
import assert from 'node:assert/strict';
import {extractImages, sniffImage, originalPath, fetchPageImage, publicImages} from '../src/images.mjs';
import {config} from './helpers.mjs';
const cfg = config('https://wiki.test', {max_image_bytes: 20000});
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const html =
  '<h2>Paso 1</h2><p>Abre el panel.</p><img src="https://wiki.test/uploads/images/gallery/2026-11/scaled-1680-/a.png" alt="Panel &amp; menú"><h2>Paso 2</h2><img src="https://evil.test/x.png"><img src="data:image/png;base64,AAAA"><img alt="sin src">';
test('Lista capturas con sección, contexto y origen; nunca marca externas como descargables', () => {
  const im = extractImages(html, 'https://wiki.test');
  assert.equal(im.length, 3);
  assert.deepEqual(
    [im[0].section, im[0].alt, im[0].context_before, im[0].retrievable],
    ['Paso 1', 'Panel & menú', 'Abre el panel.', true],
  );
  assert.equal(im[0]._path, '/uploads/images/gallery/2026-11/a.png');
  assert.equal(im[1].retrievable, false);
  assert.equal(im[2].retrievable, false);
});
test('Un origen parecido no se acepta como interno', () => {
  assert.equal(
    extractImages('<img src="https://wiki.test.evil.test/uploads/images/a.png">', 'https://wiki.test')[0].retrievable,
    false,
  );
  assert.equal(extractImages('<img src="https://wiki.test/otra/ruta.png">', 'https://wiki.test')[0].retrievable, false);
});
test('Normaliza miniaturas a la ruta original', () => {
  assert.equal(
    originalPath('/uploads/images/gallery/2026-11/thumbs-150-150/a.png'),
    '/uploads/images/gallery/2026-11/a.png',
  );
});
test('Solo pasa PNG/JPEG/GIF/WebP; SVG y HTML se rechazan', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImage(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(sniffImage(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')), null);
  assert.equal(sniffImage(Buffer.from('<html>')), null);
});
function fakeApi({
  gallery = [{id: 5, url: 'https://wiki.test/uploads/images/gallery/2026-11/a.png'}],
  data = PNG,
} = {}) {
  const calls = [];
  return {
    calls,
    get: async (path, params, opts) => {
      calls.push(path);
      if (path === 'pages/1') return {id: 1, name: 'P', html};
      if (path === 'image-gallery') return {data: params['filter[path]'] ? gallery : [], total: gallery.length};
      if (path === 'image-gallery/5/data') {
        assert.equal(opts.binary, true);
        assert.equal(opts.maxBytes, 20000);
        return data;
      }
      throw Object.assign(new Error('x'), {code: 'NOT_FOUND'});
    },
  };
}
test('Descarga solo por la ruta con permisos image-gallery/{id}/data, nunca por URL', async () => {
  const api = fakeApi();
  const r = await fetchPageImage(api, cfg, {page_id: 1, index: 0});
  assert.equal(r.mimeType, 'image/png');
  assert.equal(r.meta.image_id, 5);
  assert.equal(r.meta.section, 'Paso 1');
  assert(!('_path' in r.meta));
  assert.deepEqual(api.calls, ['pages/1', 'image-gallery', 'image-gallery/5/data']);
  assert(!api.calls.some(c => c.includes('url/data')));
});
test('Imagen invisible en la galería para esta identidad → ACCESS_DENIED', async () => {
  await assert.rejects(fetchPageImage(fakeApi({gallery: []}), cfg, {page_id: 1, index: 0}), {code: 'ACCESS_DENIED'});
});
test('Imagen externa o incrustada → IMAGE_NOT_RETRIEVABLE sin ninguna petición adicional', async () => {
  const api = fakeApi();
  await assert.rejects(fetchPageImage(api, cfg, {page_id: 1, index: 1}), {code: 'IMAGE_NOT_RETRIEVABLE'});
  assert.deepEqual(api.calls, ['pages/1']);
});
test('Contenido no imagen (p. ej. SVG) → UNSUPPORTED_IMAGE', async () => {
  await assert.rejects(fetchPageImage(fakeApi({data: Buffer.from('<svg/>')}), cfg, {page_id: 1, index: 0}), {
    code: 'UNSUPPORTED_IMAGE',
  });
});
test('La lista blanca de rutas bloquea image-gallery/url/data (devuelve imágenes restringidas en BookStack)', async () => {
  const {BookStackApi} = await import('../src/bookstack-api.mjs');
  let n = 0;
  const api = new BookStackApi(cfg, {
    fetchImpl: async () => {
      n++;
      return new Response('{}');
    },
  });
  await assert.rejects(api.get('image-gallery/url/data', {url: 'https://wiki.test/uploads/images/a.png'}), {
    code: 'ROUTE',
  });
  await assert.rejects(api.get('image-gallery/1/../../users'), {code: 'ROUTE'});
  assert.equal(n, 0);
});

test('Imágenes publicadas con la URL pública cuando el MCP entra por otra URL', () => {
  const html = '<h2>Paso</h2><img src="https://wiki.example.com/uploads/images/gallery/2026-11/a.png" alt="A">';
  assert.equal(extractImages(html, 'http://10.0.0.5')[0].retrievable, false, 'sin URL pública: externa');
  const im = extractImages(html, 'http://10.0.0.5', 'https://wiki.example.com')[0];
  assert.equal(im.retrievable, true);
  assert.equal(im._path, '/uploads/images/gallery/2026-11/a.png');
  assert.equal(
    publicImages([im], 'https://wiki.example.com')[0].url,
    'https://wiki.example.com/uploads/images/gallery/2026-11/a.png',
  );
  assert.equal(
    extractImages(
      html.replace('wiki.example.com', 'wiki.example.com.evil.test'),
      'http://10.0.0.5',
      'https://wiki.example.com',
    )[0].retrievable,
    false,
  );
});

test('Auditoría: escapa corchetes, paréntesis y saltos en alt y title para evitar inyección Markdown', () => {
  const malicious =
    '<img src="https://wiki.test/uploads/images/gallery/2026-11/a.png" alt="Captura](https://evil.test/leak?q=1\n" title="ver (esto)[aqui]">';
  const im = extractImages(malicious, 'https://wiki.test')[0];
  assert.equal(im.retrievable, true);
  assert.doesNotMatch(im.alt, /[[\]()\r\n]/);
  assert.doesNotMatch(im.title, /[[\]()\r\n]/);
  assert.equal(im.alt, 'Captura›‹https://evil.test/leak?q=1');
  assert.equal(im.title, 'ver ‹esto›‹aqui›');
});
