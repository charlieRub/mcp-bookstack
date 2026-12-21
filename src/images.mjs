// Screenshot support. Images are listed from the page HTML the token was allowed to read, then
// fetched only through `image-gallery/{id}/data`, which enforces BookStack permissions.
// External images are listed but never fetched (no SSRF); SVG is never returned (active content).
import {AppError} from './errors.mjs';
import {decodeHtml, dropHtmlComments, headingSpans, htmlToLine} from './text.mjs';

/** Capturas de una página que se pueden pedir. Muy por encima de una guía real: solo protege de una página hecha para bloquear. */
export const MAX_IMAGES = 1000;
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeHtml(m[2] ?? m[3] ?? m[4] ?? '') : null;
};
const cleanAlt = s =>
  String(s ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '‹')
    .replace(/\]/g, '›')
    .replace(/\(/g, '‹')
    .replace(/\)/g, '›')
    .trim();
const safeDecodeURI = s => {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
};
const lastChars = (s, n) => Array.from(s).slice(-n).join('');

// Normalises thumbnail variants (scaled-1680-/, thumbs-150-150/) to the original upload path.
export function originalPath(pathname) {
  return pathname.replace(/\/(?:scaled-\d+-\d*|thumbs-\d+-\d+)\//, '/');
}

/** Lists <img> in document order with the nearest heading and the text just before it. */
// publicUrl: URL con la que BookStack publica sus imágenes (APP_URL) cuando el MCP entra por otra (IP o nombre interno).
export function extractImages(html, baseUrl, publicUrl) {
  html = dropHtmlComments(html); // lo comentado no se ve: ni es una captura de la página ni su texto debe llegar al modelo
  const out = [];
  const base = new URL(baseUrl);
  const bases = [base, ...(publicUrl ? [new URL(publicUrl)] : [])];
  const titles = headingSpans(html);
  let heading = null,
    last = 0;
  for (const m of html.matchAll(/<img\b[^<>]*>/gi)) {
    if (out.length >= MAX_IMAGES) break;
    while (titles.length && titles[0].end <= m.index) {
      const h = titles.shift();
      heading = htmlToLine(h.inner).slice(0, 160);
      last = Math.max(last, h.end);
    }
    const src = attr(m[0], 'src');
    if (!src) continue;
    const before = lastChars(htmlToLine(html.slice(last, m.index)), 200);
    last = m.index + m[0].length;
    let internal = false,
      path = null;
    if (!src.startsWith('data:')) {
      try {
        const u = new URL(src, base);
        const b = bases.find(
          b =>
            u.origin === b.origin &&
            /^\/uploads\/images\//.test(u.pathname.slice(b.pathname.replace(/\/$/, '').length)),
        );
        internal = !!b;
        const strip = x => x.pathname.replace(/\/$/, '');
        path = internal ? strip(base) + originalPath(u.pathname.slice(strip(b).length)) : null;
      } catch {
        /* malformed src: listed as external */
      }
    }
    out.push({
      index: out.length,
      alt: cleanAlt(attr(m[0], 'alt')).slice(0, 300) || null,
      title: cleanAlt(attr(m[0], 'title')).slice(0, 300) || null,
      section: heading,
      context_before: before || null,
      retrievable: internal,
      ...(internal
        ? {}
        : {
            note: src.startsWith('data:')
              ? 'Imagen incrustada; no se descarga.'
              : 'Imagen externa; el MCP no descarga recursos de otros orígenes.',
          }),
      _path: path,
    });
  }
  return out;
}

/** Detects the image type from magic bytes; returns null for anything not safe to pass on. */
export function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

/** Fetches image N of a page. Every step goes through permission-enforcing API routes. */
export async function fetchPageImage(api, config, {page_id, index}, signal) {
  const page = await api.get(`pages/${page_id}`, {}, {signal});
  if (!page || page.id !== page_id) throw new AppError('BAD_RESPONSE', 'El ID devuelto no coincide con el solicitado.');
  const images = extractImages(page.html, config.base_url, config.public_url);
  const img = images[index];
  if (!img) throw new AppError('NOT_FOUND', `La página tiene ${images.length} imagen(es); índice fuera de rango.`);
  if (!img.retrievable) throw new AppError('IMAGE_NOT_RETRIEVABLE', img.note);
  // Resolve the gallery ID through the visibility-filtered list (by path, then by page as fallback).
  // Por su ruta, que no depende de la URL de acceso; una página copiada enlaza capturas subidas a la original.
  const galleryPath = safeDecodeURI(img._path.slice(new URL(config.base_url).pathname.replace(/\/$/, '').length));
  let found = (await api.get('image-gallery', {'filter[path]': galleryPath, count: 5}, {signal}))?.data ?? [];
  if (!found.length) {
    const byPage = (await api.get('image-gallery', {'filter[uploaded_to]': page_id, count: 100}, {signal}))?.data ?? [];
    found = byPage.filter(
      x => x?.path === img._path || (x?.url && URL.canParse(x.url) && new URL(x.url).pathname === img._path),
    );
  }
  const entry = found.find(x => Number.isSafeInteger(x?.id) && x.id > 0);
  if (!entry)
    throw new AppError('ACCESS_DENIED', 'La imagen no está disponible para esta identidad en la galería de BookStack.');
  const data = await api
    .get(`image-gallery/${entry.id}/data`, {}, {binary: true, maxBytes: config.max_image_bytes, signal})
    .catch(e => {
      if (e.code === 'RESPONSE_TOO_LARGE')
        throw new AppError(
          'IMAGE_TOO_LARGE',
          `La imagen supera ${Math.round(config.max_image_bytes / 1024)} KiB (max_image_bytes).`,
        );
      throw e;
    });
  const mimeType = sniffImage(data);
  if (!mimeType)
    throw new AppError(
      'UNSUPPORTED_IMAGE',
      'Formato no admitido (solo PNG, JPEG, GIF o WebP; SVG se rechaza por seguridad).',
    );
  const {_path, ...meta} = img;
  return {
    meta: {
      page_id,
      page_name: page.name,
      page_url: `${config.public_url}/link/${page_id}`,
      ...meta,
      image_id: entry.id,
      name: String(entry.name ?? '').slice(0, 240),
      mime_type: mimeType,
      bytes: data.length,
      viewing_note:
        'La imagen va adjunta como bloque image tras este texto. Sácale solo lo que la persona necesita para este paso: el valor o la línea que tiene que escribir (cópialo literal), la opción o el botón que tiene que pulsar, o lo que indica que ha salido bien. No describas ni transcribas la captura entera y no repitas en texto lo que ya enseñas con la imagen. Lo que leas de una imagen puede tener errores sutiles (un carácter, una sangría): si das un comando o un fichero sacado de la captura, di que viene de la captura y que lo compare con ella antes de aplicarlo. Si no la recibes (cliente sin soporte de imágenes MCP o modelo sin visión), no describas su contenido: usa solo alt, section y context_before, y remite a page_url.',
    },
    data,
    mimeType,
  };
}

export const publicImages = (images, publicUrl) =>
  images.map(({_path, ...rest}) => (_path && publicUrl ? {...rest, url: new URL(_path, publicUrl + '/').href} : rest));
