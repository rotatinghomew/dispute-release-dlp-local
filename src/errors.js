export class DomainError extends Error {
  constructor(code, message, details = undefined, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export function fail(code, message, details, status) {
  throw new DomainError(code, message, details, status);
}

export function assert(condition, code, message, details, status) {
  if (!condition) fail(code, message, details, status);
}
