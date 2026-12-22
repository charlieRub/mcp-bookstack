/** Public errors deliberately never carry upstream bodies, URLs, stacks or headers. */
export class AppError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = retryable;
  }
}
export function publicError(error) {
  return error instanceof AppError
    ? {code: error.code, message: error.message, retryable: error.retryable}
    : {code: 'INTERNAL', message: 'Fallo interno; consulte el registro de correlación.', retryable: false};
}
export function aborted(signal) {
  if (signal?.aborted) throw new AppError('CANCELLED', 'Operación cancelada.');
}
/**
 * Última barrera del registro: nada escribe credenciales en él, pero si un cambio futuro copiara unas cabeceras, el valor de
 * X-BookStack-Token, el de «Authorization: Token id:secreto» y un JWT de Open WebUI saldrían tachados.
 */
export const redactTokens = text =>
  text
    .replace(/(x-bookstack-token["'\\]{0,4}\s{0,4}[:=,]\s{0,4}["'\\]{0,4})[^\s"'\\]+/gi, '$1[oculto]')
    .replace(/(\btoken\s{1,4})[^\s"'\\:]{1,500}:[^\s"'\\]+/gi, '$1[oculto]')
    .replace(/\beyJ[\w-]{5,2000}\.[\w-]{5,4000}\.[\w-]{0,200}/g, '[oculto]');
/**
 * Una línea JSON que se puede ver en una terminal: JSON ya escapa los saltos y ESC, pero no los controles de 8 bits (U+009B
 * también abre una secuencia de terminal), los separadores de línea Unicode ni las marcas que invierten el texto.
 */
export const jsonLine = entry =>
  redactTokens(JSON.stringify(entry)).replace(
    /[\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  ) + '\n';
/** Registro: una línea JSON por evento en stderr (stdout es del protocolo MCP en modo stdio). */
export const writeLog = entry => process.stderr.write(jsonLine({ts: new Date().toISOString(), ...entry}));
