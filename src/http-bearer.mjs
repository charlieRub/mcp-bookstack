// Modo HTTP con token Bearer para clientes MCP «Streamable HTTP» como Open WebUI.
// Pensado para escuchar en una red privada (la red Docker del equipo de IA o 127.0.0.1); para cruzar
// la red corporativa, poner delante un proxy HTTPS o usar el modo --https con mTLS.
import fs from 'node:fs';
import http from 'node:http';
import {timingSafeEqual, createHash} from 'node:crypto';
import {z} from 'zod';
import {AppError, writeLog} from './errors.mjs';
import {createMcpHttpHandler, deny, checkRequest, logRejection} from './mcp-handler.mjs';

const schema = z
  .object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(0).max(65535).default(8765),
    bearer_token_file: z.string().optional(), // archivo con el token (permisos 600)
    bearer_token: z.string().optional(), // o el token directamente (variable de entorno)
    allowed_hosts: z.array(z.string().min(1)).min(1).max(20), // cabecera Host aceptada (anti DNS rebinding)
    max_connections: z.number().int().min(1).max(256).default(32),
    max_active_requests: z.number().int().min(1).max(64).default(16),
  })
  .strict();

const digest = s => createHash('sha256').update(String(s)).digest();

function readBearerToken({bearer_token, bearer_token_file}) {
  let token = bearer_token?.trim();
  if (!token) {
    if (!bearer_token_file)
      throw new AppError('CONFIG', 'Falta el token Bearer (MCP_BEARER_TOKEN o MCP_BEARER_TOKEN_FILE).');
    try {
      if (process.platform !== 'win32' && fs.statSync(bearer_token_file).mode & 0o077) throw new Error();
      token = fs.readFileSync(bearer_token_file, 'utf8').trim();
    } catch {
      throw new AppError('CONFIG', 'No se puede leer el token Bearer o su archivo no tiene permisos 600.');
    }
  }
  if (!/^[A-Za-z0-9._~-]{32,}$/.test(token))
    throw new AppError(
      'CONFIG',
      'El token Bearer debe tener al menos 32 caracteres (por ejemplo: openssl rand -hex 32).',
    );
  return token;
}

export function startHttpBearer(config, input, {audit = writeLog} = {}) {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new AppError('CONFIG', 'Configuración HTTP inválida (host, port, bearer_token_file, allowed_hosts).');
  const o = parsed.data;
  const expectedDigest = digest(readBearerToken(o));
  const hosts = new Set(o.allowed_hosts.map(h => h.toLowerCase()));
  const mcpHandler = createMcpHttpHandler(config, {audit, maxActive: o.max_active_requests});

  const isAuthorized = req => {
    const auth = String(req.headers.authorization ?? '');
    // El esquema no distingue mayúsculas (RFC 9110); el token sí.
    return /^bearer /i.test(auth) && timingSafeEqual(digest(auth.slice(7).trim()), expectedDigest);
  };
  const server = http.createServer({maxHeaderSize: 8192, connectionsCheckingInterval: 2000}, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Comprobación de vida para Docker: sin autenticación y sin ningún dato.
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'text/plain'});
      return res.end('ok');
    }
    const isAttachment = req.url === '/adjuntos';
    const rejection = isAuthorized(req)
      ? checkRequest(req, hosts, isAttachment ? {path: '/adjuntos', type: /^image\/(?:png|jpeg)$/i} : {})
      : [401, 'Token Bearer ausente o incorrecto.'];
    if (rejection) {
      logRejection(audit, req, rejection);
      return deny(res, ...rejection);
    }
    // Open WebUI puede reenviar quién pregunta (ENABLE_FORWARD_USER_INFO_HEADERS); server.mjs lo anota en la auditoría.
    // X-BookStack-Token también llega a server.mjs (ctx.http), que la usa si está permitida. Es un secreto: aquí no se anota
    // ninguna cabecera de la petición salvo Host, y jsonLine la tacharía.
    void (isAttachment ? mcpHandler.receiveAttachment(req, res) : mcpHandler.handle(req, res));
  });
  server.maxConnections = o.max_connections;
  server.maxHeadersCount = 40;
  server.requestTimeout = 60000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.on('clientError', (_e, socket) => socket.destroy());
  server.listen(o.port, o.host);
  return {server, close: () => mcpHandler.close(server)};
}
