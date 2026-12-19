// Parte común de los dos modos de red (http-bearer.mjs y https.mjs): un cliente de BookStack, un índice y un
// almacén de propuestas compartidos por todas las peticiones, y el manejador MCP. Cada modo añade su autenticación.
import {createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {BookStackApi} from './bookstack-api.mjs';
import {SectionIndex} from './search-index.mjs';
import {createServer} from './server.mjs';
import {WikiStructure} from './structure.mjs';
import {createProposalStore} from './proposal-store.mjs';

/** Cuerpo máximo de una petición: 64 KiB, y con escritura lo que quepa en un cambio de write_max_chars. */
export const maxBodyBytes = config => 65536 + (config.write_enabled ? config.write_max_chars * 2 : 0);

/** Respuesta de error mínima. */
export function deny(res, status, message) {
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify({error: message}));
}

/** Comprobaciones iguales en los dos modos. Devuelve [estado, mensaje] si hay que rechazar la petición. */
export function checkRequest(req, hosts) {
  if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return [403, 'Host no permitido.'];
  if (req.headers.origin !== undefined) return [403, 'No se admiten peticiones desde navegadores.'];
  if (req.url !== '/mcp') return [404, 'Ruta no encontrada: use /mcp.'];
  if (req.method !== 'POST') return [405, 'Solo POST (MCP Streamable HTTP sin sesión).'];
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    return [415, 'Content-Type debe ser application/json.'];
  return null;
}

/** audit: función de registro; auditPeticion: la misma, con los datos de la petición en curso. */
export function createMcpHttpHandler(config, {audit, auditRequest = audit, maxActive}) {
  const api = new BookStackApi(config);
  const index = config.index_enabled ? new SectionIndex(api, config, audit).start() : undefined;
  const store = createProposalStore();
  const structure = new WikiStructure(api, config, index); // compartida: su caché sirve a todas las peticiones
  const handlerOptions = {maxRequestBodySize: maxBodyBytes(config), onerror: () => {}};
  const handler = createMcpHandler(() => createServer(config, {api, index, store, structure, audit: auditRequest}), {
    legacy: 'stateless',
    ...handlerOptions,
  });
  const nodeHandler = toNodeHandler(handler, handlerOptions);
  let active = 0;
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
    async close(server) {
      index?.stop();
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      await handler.close();
      await api.close();
    },
  };
}
