// Quién hace la petición, según Open WebUI.
//
// Sin MCP_USER_JWT_SECRET: la cabecera X-OpenWebUI-User-Email, que vale lo que valga el token Bearer.
// Con él: solo un X-OpenWebUI-User-Jwt firmado con ese secreto. Las cabeceras planas no cuentan ni como respaldo, porque
// Open WebUI vuelve a ellas si no consigue firmar y cualquiera con el token Bearer puede escribirlas.
import {createHmac, timingSafeEqual} from 'node:crypto';
import {normalizeEmail} from './config.mjs';
import {AppError} from './errors.mjs';

export const JWT_HEADER = 'x-openwebui-user-jwt';
const ISSUER = 'open-webui';
const MAX_JWT_CHARS = 6000;
const CLOCK_SKEW_S = 60; // relojes de dos servidores que no van a la par
const NOBODY = Object.freeze({email: '', name: ''});

const readPart = part => {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

/** Comprueba el JWT. Devuelve {email, name}, o {reason} con el motivo del rechazo; nunca parte de su contenido. */
export function verifyUserJwt(jwt, secret, now = Date.now()) {
  if (!jwt) return {reason: 'falta la cabecera X-OpenWebUI-User-Jwt'};
  const parts = jwt.length <= MAX_JWT_CHARS && /^[\w-]+\.[\w-]+\.[\w-]*$/.test(jwt) ? jwt.split('.') : null;
  const header = parts && readPart(parts[0]);
  if (!header) return {reason: 'el JWT no tiene un formato válido'};
  // El algoritmo no lo elige quien envía el JWT: siempre es HS256. Las extensiones obligatorias (crit) no se admiten.
  if (header.alg !== 'HS256' || header.crit !== undefined) return {reason: 'el JWT no usa HS256'};
  const expected = Buffer.from(createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url'));
  const received = Buffer.from(parts[2]);
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    return {
      reason:
        'la firma no es correcta (MCP_USER_JWT_SECRET debe ser igual que FORWARD_USER_INFO_HEADER_JWT_SECRET de Open WebUI)',
    };
  // Desde aquí el contenido es de quien tiene el secreto.
  const claims = readPart(parts[1]);
  if (claims?.iss !== ISSUER) return {reason: 'el emisor del JWT no es open-webui'};
  const seconds = now / 1000;
  if (!Number.isFinite(claims.exp)) return {reason: 'el JWT no dice cuándo caduca'};
  if (claims.exp <= seconds)
    return {
      reason:
        'el JWT ha caducado. Basta con repetir la petición en un mensaje nuevo; si pasa a menudo, sube FORWARD_USER_INFO_HEADER_JWT_EXPIRES_SECONDS en Open WebUI o revisa los relojes de los servidores',
    };
  for (const claim of ['iat', 'nbf'])
    if (claims[claim] !== undefined && !(Number.isFinite(claims[claim]) && claims[claim] <= seconds + CLOCK_SKEW_S))
      return {reason: 'el JWT tiene fecha futura: revisa los relojes de los servidores'};
  const email = typeof claims.email === 'string' && claims.email.length <= 200 ? normalizeEmail(claims.email) : '';
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return {reason: 'el JWT no lleva un correo válido'};
  return {email, name: typeof claims.name === 'string' ? claims.name.slice(0, 200) : ''};
}

/** El nombre puede llegar codificado como URL en la cabecera plana; en el JWT va tal cual. */
function decodeName(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Persona de una petición HTTP: {email, name}, vacíos si no se identifica. Con MCP_USER_JWT_SECRET y sin un JWT válido,
 * también error (para rechazarla) y reason (para el registro). header(nombre) devuelve el valor de una cabecera.
 */
export function identityFrom(header, config) {
  if (!config.user_jwt_secret)
    return {
      email: normalizeEmail(header('x-openwebui-user-email')),
      name: decodeName(String(header('x-openwebui-user-name') ?? '').slice(0, 200)),
    };
  const who = verifyUserJwt(header(JWT_HEADER)?.trim(), config.user_jwt_secret);
  if (!who.reason) return who;
  return {
    ...NOBODY,
    reason: who.reason,
    error: new AppError(
      'INVALID_IDENTITY',
      `Este servidor solo atiende peticiones con la identidad firmada por Open WebUI, y esta no vale: ${who.reason}. Díselo a la persona para que avise al administrador; no lo intentes con otra herramienta.`,
    ),
  };
}
