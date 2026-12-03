export class HttpError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;

  constructor(statusCode: number, message: string, details?: unknown, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code ?? codeFromStatus(statusCode);
    this.details = details;
  }
}

const codeFromStatus = (statusCode: number) => {
  switch (statusCode) {
    case 400: return 'VALIDATION_ERROR';
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    default: return 'INTERNAL_ERROR';
  }
};

export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, details, 'VALIDATION_ERROR');
export const unauthorized = (message = 'Unauthorized') => new HttpError(401, message, undefined, 'UNAUTHORIZED');
export const forbidden = (message = 'Forbidden') => new HttpError(403, message, undefined, 'FORBIDDEN');
export const notFound = (message: string) => new HttpError(404, message, undefined, 'NOT_FOUND');
export const conflict = (message: string, details?: unknown) => new HttpError(409, message, details, 'CONFLICT');

export const serviceUnavailable = (message: string, code = 'SERVICE_UNAVAILABLE') => new HttpError(503, message, undefined, code);

export type ErrorShape = {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
};

export const duplicateConflict = (err: unknown) => {
  const duplicate = err as {
    code?: number;
    keyPattern?: Record<string, unknown>;
    keyValue?: Record<string, unknown>;
  };
  if (duplicate?.code !== 11000) return null;
  const key = duplicate.keyPattern ?? duplicate.keyValue;
  if (key?.organizationId && key?.name) {
    return { message: 'Tên Connector đã tồn tại trong tổ chức này.', details: { field: 'name' } as unknown };
  }
  return { message: 'Giá trị đã tồn tại.', details: undefined as unknown };
};

export const VALIDATION_FAILED_MESSAGE = 'Dữ liệu không hợp lệ.';

/** True when `toErrorShape` falls back to the generic 500 for this error. */
export const isUnexpectedError = (err: unknown) =>
  !(err instanceof HttpError)
  && !duplicateConflict(err)
  && !['ValidationError', 'CastError'].includes((err as { name?: string } | null)?.name ?? '');

/**
 * One error shape for the web handler, MCP and OAuth (AD-50). `details` is
 * kept; a Mongoose ValidationError gets a short message (no paths or values)
 * and lists only the failing field names in `details.fields`.
 */
export const toErrorShape = (err: unknown): ErrorShape => {
  if (err instanceof HttpError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }

  const duplicate = duplicateConflict(err);
  if (duplicate) {
    return {
      statusCode: 409,
      code: 'CONFLICT',
      message: duplicate.message,
      ...(duplicate.details ? { details: duplicate.details } : {}),
    };
  }

  const name = (err as { name?: string } | null)?.name;
  if (name === 'ValidationError') {
    const fields = Object.keys((err as { errors?: Record<string, unknown> }).errors ?? {}).sort();
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: VALIDATION_FAILED_MESSAGE,
      ...(fields.length ? { details: { fields } } : {}),
    };
  }
  if (name === 'CastError') {
    // The raw message names the model, path and value (review L10).
    return { statusCode: 400, code: 'VALIDATION_ERROR', message: VALIDATION_FAILED_MESSAGE };
  }

  return { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error.' };
};
