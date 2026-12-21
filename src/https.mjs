// Modo HTTPS con mTLS entre máquinas: TLS 1.3, certificado de cliente de una CA propia y huella en lista cerrada.
import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'node:fs';
import https from 'node:https';
import {z} from 'zod';
import {AppError, writeLog} from './errors.mjs';
import {createMcpHttpHandler, deny, checkRequest, logRejection} from './mcp-handler.mjs';

const schema = z
  .object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(0).max(65535).default(8443),
    key_file: z.string(), // clave privada del servidor (permisos 600)
    cert_file: z.string(),
    client_ca_file: z.string(), // CA que firma los certificados de cliente
    allowed_hosts: z.array(z.string().min(1)).min(1).max(20),
    allowed_client_fingerprints: z
      .array(z.string().regex(/^[a-fA-F0-9]{64}$/))
      .min(1)
      .max(20), // SHA-256
    max_connections: z.number().int().min(1).max(256).default(32),
  })
  .strict();

function readCertificates({key_file, cert_file, client_ca_file}) {
  try {
    if (process.platform !== 'win32' && fs.statSync(key_file).mode & 0o077) throw new Error();
    return {key: fs.readFileSync(key_file), cert: fs.readFileSync(cert_file), ca: fs.readFileSync(client_ca_file)};
  } catch {
    throw new AppError('CONFIG', 'No se pudieron cargar los certificados o la clave privada no tiene permisos 600.');
  }
}

export function startHttps(config, input, {audit = writeLog} = {}) {
  if (!config.base_url.startsWith('https://'))
    throw new AppError('CONFIG', 'El modo remoto requiere HTTPS también hacia BookStack.');
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new AppError('CONFIG', 'Configuración mTLS inválida.');
  const o = parsed.data;
  const certificates = readCertificates(o);
  const fingerprints = new Set(o.allowed_client_fingerprints.map(x => x.toLowerCase()));
  const hosts = new Set(o.allowed_hosts.map(x => x.toLowerCase()));

  // Cada línea de auditoría lleva la huella del cliente que hizo la petición.
  const clientFingerprint = new AsyncLocalStorage();
  const auditRequest = entry => audit({...entry, client_certificate_sha256: clientFingerprint.getStore()});
  const mcpHandler = createMcpHttpHandler(config, {audit, auditRequest, maxActive: 16});

  const tls = {
    ...certificates,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxHeaderSize: 8192,
    connectionsCheckingInterval: 2000, // cada cuánto se aplican los plazos (30 s por defecto)
    handshakeTimeout: 5000,
  };
  const server = https.createServer(tls, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const fingerprint = req.socket.getPeerCertificate()?.fingerprint256?.replaceAll(':', '').toLowerCase();
    const known = req.socket.authorized && fingerprints.has(fingerprint);
    const rejection = known ? checkRequest(req, hosts) : [403, 'Cliente no autorizado.'];
    if (rejection) {
      logRejection(audit, req, rejection);
      return deny(res, ...rejection);
    }
    void clientFingerprint.run(fingerprint, () => mcpHandler.handle(req, res));
  });
  server.maxConnections = o.max_connections;
  server.maxHeadersCount = 30;
  server.requestTimeout = 35000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;
  server.on('tlsClientError', () => {});
  server.on('clientError', (_e, socket) => socket.destroy());
  server.listen(o.port, o.host);
  return {server, close: () => mcpHandler.close(server)};
}
