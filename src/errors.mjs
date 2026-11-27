export class FlowError extends Error {
  constructor(code, message = code, details = undefined, options = undefined) {
    super(message, options);
    this.name = 'FlowError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function fail(code, message = code, details = undefined) {
  throw new FlowError(code, message, details);
}

export function errorCode(error, fallback = 'INTERNAL_ERROR') {
  return error instanceof FlowError ? error.code : fallback;
}

export function safeError(error) {
  if (error instanceof FlowError) return { code: error.code, message: error.message };
  return { code: 'INTERNAL_ERROR', message: 'An internal operation failed' };
}

export function asFlowError(error, code, message = code) {
  return error instanceof FlowError ? error : new FlowError(code, message, undefined, { cause: error });
}
