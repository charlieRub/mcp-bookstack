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
/** Registro: una línea JSON por evento en stderr (stdout es del protocolo MCP en modo stdio). */
export const writeLog = entry => process.stderr.write(JSON.stringify({ts: new Date().toISOString(), ...entry}) + '\n');
