// Limpieza de las capturas del chat antes de guardarlas. No se confía en la extensión ni en el tipo declarado: se recorre el
// archivo entero y se escribe otro solo con lo necesario para dibujarlo. Fuera quedan metadatos (EXIF, GPS, textos),
// perfiles, miniaturas y cualquier dato añadido. Los píxeles de un PNG se descomprimen, se miden y se vuelven a comprimir.
// Solo PNG y JPEG: ni SVG (puede llevar código) ni formatos con más superficie. Sin bibliotecas nativas.
import {promisify} from 'node:util';
import zlib from 'node:zlib';
import {AppError} from './errors.mjs';

const inflate = promisify(zlib.inflate);
const deflate = promisify(zlib.deflate);

const MAX_SIDE = 16384;
const MAX_RAW_BYTES = 70 * 1024 * 1024; // píxeles descomprimidos: 4096 × 4096 con transparencia. Frena las «bombas»
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const bad = why => new AppError('UNSUPPORTED_IMAGE', `La captura no se admite: ${why}.`);

/** Devuelve {data, type} con la imagen rehecha, o lanza UNSUPPORTED_IMAGE. */
export async function cleanImage(buf) {
  if (buf.subarray(0, 8).equals(PNG_HEADER)) return {data: await cleanPng(buf), type: 'image/png'};
  if (buf[0] === 0xff && buf[1] === 0xd8) return {data: cleanJpeg(buf), type: 'image/jpeg'};
  throw bad('solo PNG o JPEG');
}

// ---------------------------------------------------------------- PNG
const DEPTHS = {0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16]}; // por tipo de color
const CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4};
const KEEP = {gAMA: 4, cHRM: 32, sRGB: 1, pHYs: 9}; // auxiliares de longitud fija que afectan al color o al tamaño
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

async function cleanPng(buf) {
  let pos = 8,
    head = null,
    ended = false;
  const idat = [];
  const extra = new Map();
  while (!ended) {
    if (pos + 12 > buf.length) throw bad('el PNG está cortado');
    const size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + size;
    if (!/^[A-Za-z]{4}$/.test(type) || end > buf.length) throw bad('el PNG está dañado');
    if (zlib.crc32(buf.subarray(pos + 4, end - 4)) !== buf.readUInt32BE(end - 4)) throw bad('el PNG está dañado');
    const data = buf.subarray(pos + 8, end - 4);
    if ((type === 'IHDR') !== (pos === 8)) throw bad('el PNG está dañado');
    if (type === 'IHDR') head = readHeader(data);
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else if (type === 'PLTE') {
      if (extra.has(type) || idat.length || !size || size % 3 || size > 768) throw bad('la paleta no es válida');
      extra.set(type, data);
    } else if (type === 'tRNS') {
      if (extra.has(type) || idat.length || !size || size > 256) throw bad('la transparencia no es válida');
      extra.set(type, data);
    } else if (KEEP[type] === size && !extra.has(type) && !idat.length) extra.set(type, data);
    else if (/^[A-Z]/.test(type)) throw bad('el PNG lleva un bloque desconocido');
    pos = end;
  }
  if (head.color === 3 && !extra.has('PLTE')) throw bad('falta la paleta');
  const raw = await inflate(Buffer.concat(idat), {maxOutputLength: head.raw}).catch(() => {
    throw bad('los píxeles no corresponden a su tamaño');
  });
  if (raw.length !== head.raw) throw bad('los píxeles no corresponden a su tamaño');
  for (const p of head.passes)
    for (let y = 0; y < p.rows; y++) if (raw[p.start + y * p.stride] > 4) throw bad('los píxeles no son válidos');
  return Buffer.concat([
    PNG_HEADER,
    chunk('IHDR', head.data),
    ...['cHRM', 'gAMA', 'sRGB', 'PLTE', 'tRNS', 'pHYs'].filter(t => extra.has(t)).map(t => chunk(t, extra.get(t))),
    chunk('IDAT', await deflate(raw, {level: 6})),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function readHeader(data) {
  if (data.length !== 13) throw bad('el PNG está dañado');
  const [w, h] = [data.readUInt32BE(0), data.readUInt32BE(4)];
  const [depth, color, method, filter, interlace] = data.subarray(8);
  if (!DEPTHS[color]?.includes(depth) || method || filter || interlace > 1) throw bad('el PNG está dañado');
  checkSize(w, h);
  const bits = depth * CHANNELS[color];
  const passes = [];
  let raw = 0;
  for (const [x0, y0, dx, dy] of interlace ? ADAM7 : [[0, 0, 1, 1]]) {
    const cols = Math.ceil((w - x0) / dx),
      rows = Math.ceil((h - y0) / dy);
    if (cols <= 0 || rows <= 0) continue;
    const stride = 1 + Math.ceil((cols * bits) / 8);
    passes.push({start: raw, rows, stride});
    raw += rows * stride;
  }
  if (raw > MAX_RAW_BYTES) throw bad('es demasiado grande');
  return {data: Buffer.from(data), color, passes, raw};
}

function checkSize(w, h) {
  if (!w || !h) throw bad('no tiene tamaño');
  if (w > MAX_SIDE || h > MAX_SIDE) throw bad('es demasiado grande');
}

// ---------------------------------------------------------------- JPEG
function cleanJpeg(buf) {
  const out = [Buffer.from([0xff, 0xd8])];
  let pos = 2,
    sized = false,
    scans = 0;
  for (;;) {
    if (buf[pos] !== 0xff) throw bad('el JPEG está dañado');
    while (buf[pos] === 0xff) pos++; // relleno permitido
    const m = buf[pos++];
    if (m === undefined) throw bad('el JPEG está cortado');
    if (m === 0xd9) break; // fin: lo que venga detrás se descarta
    const size = pos + 2 <= buf.length ? buf.readUInt16BE(pos) : 0;
    const end = pos + size;
    if (size < 2 || end > buf.length) throw bad('el JPEG está cortado');
    const body = buf.subarray(pos + 2, end);
    const adobe = m === 0xee && size === 14 && body.toString('latin1', 0, 5) === 'Adobe'; // dice cómo leer el color
    if ([0xc0, 0xc1, 0xc2].includes(m)) {
      if (sized || body.length < 6 || ![1, 3, 4].includes(body[5]) || body.length !== 6 + 3 * body[5])
        throw bad('el JPEG está dañado');
      const [h, w] = [body.readUInt16BE(1), body.readUInt16BE(3)];
      checkSize(w, h);
      if (w * h * body[5] > MAX_RAW_BYTES) throw bad('es demasiado grande');
      sized = true;
    } else if (![0xdb, 0xc4, 0xda, 0xdd].includes(m) && !adobe) {
      if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) {
        pos = end; // metadatos y comentarios: fuera
        continue;
      }
      throw bad('el JPEG lleva un bloque desconocido');
    }
    out.push(Buffer.from([0xff, m]), buf.subarray(pos, end));
    pos = end;
    if (m !== 0xda) continue;
    if (!sized || ++scans > 100) throw bad('el JPEG está dañado');
    // Datos de la imagen: hasta el primer marcador que no sea un byte escapado (FF 00) ni un reinicio (FF D0–D7).
    const start = pos;
    for (;;) {
      pos = buf.indexOf(0xff, pos);
      if (pos < 0 || pos + 1 >= buf.length) throw bad('el JPEG está cortado');
      const next = buf[pos + 1];
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
      pos += 2;
    }
    out.push(buf.subarray(start, pos));
  }
  if (!scans) throw bad('el JPEG no tiene imagen');
  return Buffer.concat([...out, Buffer.from([0xff, 0xd9])]);
}
