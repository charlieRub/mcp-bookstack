// Parte común de los dos modos de red (http-bearer.mjs y https.mjs): un cliente de BookStack, un índice y un
// almacén de propuestas compartidos por todas las peticiones, y el manejador MCP. Cada modo añade su autenticación.
import {setTimeout as sleep} from 'node:timers/promises';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {MAX_ATTACHMENT_BYTES} from './attachments.mjs';
import {BookStackApi} from './bookstack-api.mjs';
import {SectionIndex} from './search-index.mjs';
import {inList} from './config.mjs';
import {AppError} from './errors.mjs';
import {identityFrom} from './identity.mjs';
import {createServer} from './server.mjs';
import {WikiStructure} from './structure.mjs';
import {createProposalStore} from './proposal-store.mjs';
import {TOKEN_HEADER, UserSessions} from './user-tokens.mjs';

/** Cuerpo máximo de una petición: 64 KiB, y con escritura lo que quepa en un cambio de write_max_chars. */
export const maxBodyBytes = config => 65536 + (config.write_enabled ? config.write_max_chars * 2 : 0);

/** Respuesta de error mínima, con las cabeceras que pide RFC 9110 (401 y 405). */
export function deny(res, status, message) {
  // Se rechaza sin leer el cuerpo: si la conexión siguiera abierta, quien lo envía poco a poco ocuparía una plaza.
  const headers = {'Content-Type': 'application/json', Connection: 'close'};
  if (status === 401) headers['WWW-Authenticate'] = 'Bearer';
  else if (status === 405) headers.Allow = 'POST';
  res.writeHead(status, headers);
  res.end(JSON.stringify({error: message}));
}

/** Comprobaciones iguales en los dos modos. Devuelve [estado, mensaje] si hay que rechazar la petición. */
export function checkRequest(req, hosts, {path = '/mcp', type = /^application\/json(?:;|$)/i} = {}) {
  if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return [403, 'Host no permitido.'];
  if (req.headers.origin !== undefined) return [403, 'No se admiten peticiones desde navegadores.'];
  if (req.url !== path) return [404, 'Ruta no encontrada: use /mcp.'];
  if (req.method !== 'POST') return [405, 'Solo POST (MCP Streamable HTTP sin sesión).'];
  if (!type.test(req.headers['content-type'] ?? '')) return [415, 'Content-Type no admitido.'];
  return null;
}

// El registro rota por tamaño: sin tope, quien no tiene el token podría borrar la auditoría a base de rechazos.
const MAX_REJECTIONS_LOGGED = 120; // por minuto; del resto se anota cuántos
const rejections = new WeakMap(); // función de registro → {since, logged, omitted}

/** Petición rechazada, en el registro: un Host que falta en MCP_ALLOWED_HOSTS o un token mal copiado se ven aquí. */
export function logRejection(audit, req, [status, reason]) {
  const now = Date.now();
  let w = rejections.get(audit);
  if (!w || now - w.since >= 60000) {
    if (w?.omitted) audit({event: 'http_rejected_omitted', omitidos: w.omitted});
    rejections.set(audit, (w = {since: now, logged: 0, omitted: 0}));
  }
  if (w.logged >= MAX_REJECTIONS_LOGGED) return void w.omitted++;
  w.logged++;
  audit({
    event: 'http_rejected',
    status,
    reason,
    host: String(req.headers.host ?? '').slice(0, 100),
    ip: req.socket.remoteAddress,
  });
}

const MAX_UPLOADS = 4; // capturas que se reciben a la vez: cada una ocupa memoria hasta completarse
const DRAIN_MS = 8000; // Docker espera 10 s antes de matar el proceso

/** audit: función de registro; auditPeticion: la misma, con los datos de la petición en curso. */
export function createMcpHttpHandler(config, {audit, auditRequest = audit, maxActive}) {
  const api = new BookStackApi(config);
  // El índice se construye con el token común; sin él, cada persona busca con el buscador de BookStack y su token.
  const index = config.index_enabled && config.token_id ? new SectionIndex(api, config, audit) : undefined;
  const users = new UserSessions(config, {api, index, audit}); // antes de arrancar nada: valida el archivo de tokens
  index?.start();
  const store = createProposalStore();
  const structure = new WikiStructure(api, config, index); // compartida: su caché sirve a todas las peticiones
  const handlerOptions = {maxRequestBodySize: maxBodyBytes(config), onerror: () => {}};
  const handler = createMcpHandler(
    () => createServer(config, {api, index, store, structure, users, audit: auditRequest}),
    {
      legacy: 'stateless',
      ...handlerOptions,
    },
  );
  const nodeHandler = toNodeHandler(handler, handlerOptions);
  let active = 0;
  let uploading = 0;
  return {
    async handle(req, res) {
      if (active >= maxActive) return deny(res, 503, 'Servidor ocupado; reintente.');
      active++;
      res.once('close', () => active--);
      try {
        await nodeHandler(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    },
    /** POST /adjuntos: una captura del chat (los bytes tal cual). Devuelve su número: el modelo la nombra como adjunto:N. */
    async receiveAttachment(req, res) {
      if (!config.write_enabled || !config.chat_images)
        return deny(res, 404, 'Las capturas del chat no están activadas.');
      // Quién es y si puede, antes de leer un solo byte de la captura.
      const identity = identityFrom(name => req.headers[name], config);
      const who = {owner: identity.email, chat: String(req.headers['x-openwebui-chat-id'] ?? '').slice(0, 200)};
      const reject = (...reason) => deny(res, ...reason);
      const rejectError = (status, e) => {
        audit({
          event: 'chat_image',
          status: e.code,
          ...(who.owner ? {usuario: who.owner} : {}),
          ...(identity.reason ? {motivo: identity.reason} : {}),
          ip: req.socket.remoteAddress,
        });
        return reject(status, e.message);
      };
      if (identity.error) return rejectError(403, identity.error);
      if (!who.owner || !who.chat)
        return reject(400, 'Faltan la persona o el chat (ENABLE_FORWARD_USER_INFO_HEADERS).');
      if (!inList(config.allowed_users, who.owner) || !inList(config.write_users, who.owner))
        return reject(403, 'Persona no autorizada.');
      // El mismo token que se le pedirá para usar la captura. Aquí no se prueba contra BookStack: eso pasa al usarla.
      try {
        users.tokenFor(req.headers[TOKEN_HEADER]?.trim(), who.owner);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        return rejectError(e.retryable ? 503 : 403, e);
      }
      if (Number(req.headers['content-length']) > MAX_ATTACHMENT_BYTES) return reject(413, 'La captura pasa de 8 MB.');
      if (uploading >= MAX_UPLOADS) return deny(res, 503, 'Servidor ocupado; reintente.');
      uploading++;
      res.once('close', () => uploading--);
      const start = performance.now();
      const duration = () => ({duration_ms: Math.round(performance.now() - start)});
      try {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          if ((size += c.length) > MAX_ATTACHMENT_BYTES) return reject(413, 'La captura pasa de 8 MB.');
          chunks.push(c);
        }
        const n = await store.attachments.add(who, Buffer.concat(chunks));
        audit({event: 'chat_image', status: 'ok', usuario: who.owner, n, bytes: size, ...duration()});
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({n}));
      } catch (e) {
        audit({
          event: 'chat_image',
          status: e instanceof AppError ? e.code : 'error',
          ip: req.socket.remoteAddress,
          ...duration(),
        });
        if (!res.headersSent) deny(res, 400, e instanceof AppError ? e.message : 'No se pudo leer la captura.');
      }
    },
    async close(server) {
      index?.stop();
      // No se admite nada nuevo, pero lo que está en curso termina: cortar una escritura deja sin saber si se guardó.
      const closed = new Promise(r => server.close(r));
      for (const limit = Date.now() + DRAIN_MS; (active || uploading) && Date.now() < limit;) await sleep(50);
      server.closeAllConnections();
      await closed;
      await handler.close();
      await api.close();
    },
  };
}
