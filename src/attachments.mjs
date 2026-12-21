// Capturas que la persona adjunta en el chat, para subirlas a BookStack si acepta el cambio. El cliente (el filtro de
// Open WebUI) las entrega en POST /adjuntos con la misma persona y el mismo chat que lleva cada llamada a herramienta.
// Solo en memoria: se borran solas, y nadie puede usar las de otra persona u otro chat.
import {createHash} from 'node:crypto';
import {cleanImage} from './clean-image.mjs';
import {AppError} from './errors.mjs';

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_PER_CHAT = 60;
const MAX_CHAT_BYTES = 32 * 1024 * 1024; // un solo chat no puede llenar la memoria ni echar las capturas de los demás
const MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const TTL_MS = 4 * 3600 * 1000;

const keyOf = ({owner, chat}) => (owner && chat ? JSON.stringify([owner, chat]) : null);

export class Attachments {
  chats = new Map(); // «persona, chat» → {used, items: [{n, hash, data, type}]}, del menos al más reciente
  bytes = 0;
  last = Promise.resolve();

  constructor({maxTotal = MAX_TOTAL_BYTES, maxChat = MAX_CHAT_BYTES, ttl = TTL_MS, now = Date.now} = {}) {
    Object.assign(this, {maxTotal, maxChat: Math.min(maxChat, maxTotal), ttl, now});
  }

  /**
   * Limpia una captura, la guarda y devuelve su número en el chat. La misma imagen conserva siempre el suyo.
   * De una en una: descomprimir una imagen grande ocupa memoria.
   */
  add(who, original) {
    const turn = this.last.then(() => this.addNow(who, original));
    this.last = turn.catch(() => {});
    return turn;
  }

  async addNow(who, original) {
    const key = keyOf(who);
    if (!key) throw new AppError('INVALID', 'Faltan la persona o el chat (ENABLE_FORWARD_USER_INFO_HEADERS).');
    if (original.length > MAX_ATTACHMENT_BYTES) throw new AppError('IMAGE_TOO_LARGE', 'La captura pasa de 8 MB.');
    this.expire();
    const hash = createHash('sha256').update(original).digest('hex');
    const same = this.touch(key)?.items.find(x => x.hash === hash);
    if (same) return same.n;
    const {data, type} = await cleanImage(original);
    if (data.length > MAX_ATTACHMENT_BYTES) throw new AppError('IMAGE_TOO_LARGE', 'La captura pasa de 8 MB.');
    const chat = this.touch(key) ?? {items: []};
    if (chat.items.length >= MAX_PER_CHAT) throw new AppError('TOO_MANY_IMAGES', `Máximo ${MAX_PER_CHAT} por chat.`);
    if (chat.items.reduce((sum, x) => sum + x.data.length, data.length) > this.maxChat)
      throw new AppError('TOO_MANY_IMAGES', 'Las capturas de este chat ocupan demasiado: sigue en un chat nuevo.');
    const item = {n: chat.items.length + 1, hash, data, type};
    chat.items.push(item);
    chat.used = this.now();
    this.chats.set(key, chat);
    this.bytes += data.length;
    // Si no cabe, se van los chats que llevan más tiempo sin usarse.
    for (const old of this.chats.keys()) {
      if (this.bytes <= this.maxTotal || old === key) break;
      this.drop(old);
    }
    return item.n;
  }

  list(who) {
    this.expire();
    return this.touch(keyOf(who))?.items ?? [];
  }

  touch(key) {
    const chat = this.chats.get(key);
    if (!chat) return null;
    this.chats.delete(key); // reinsertar lo deja como el más reciente
    chat.used = this.now();
    this.chats.set(key, chat);
    return chat;
  }

  drop(key) {
    for (const x of this.chats.get(key).items) this.bytes -= x.data.length;
    this.chats.delete(key);
  }

  expire() {
    for (const [key, chat] of this.chats) if (this.now() - chat.used > this.ttl) this.drop(key);
  }
}
