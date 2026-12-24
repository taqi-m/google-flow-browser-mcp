export const HTTP_STATUS = Object.freeze({
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  GONE: 410,
  HEALING_REQUIRED: 428,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  NOT_IMPLEMENTED: 501,
});

export const STATUS_DESCRIPTIONS = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
});

export const ERROR_CODE_TO_STATUS = Object.freeze({
  BAD_REQUEST: 400,
  VALIDATION_ERROR: 400,
  INVALID_PROFILE_DIR: 400,
  SYSTEM_VOICE_IMMUTABLE: 400,
  LIMIT_EXCEEDED: 400,
  AUTH_EXPIRED: 401,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  ACCOUNT_NOT_FOUND: 404,
  JOB_NOT_FOUND: 404,
  ASSET_NOT_FOUND: 404,
  CHAT_NOT_FOUND: 404,
  HEAL_NOT_FOUND: 404,
  CONFLICT: 409,
  PREFLIGHT_MISMATCH: 409,
  TURN_IN_PROGRESS: 409,
  GONE: 410,
  APPROVAL_EXPIRED: 410,
  HEALING_REQUIRED: 428,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  NOT_IMPLEMENTED: 501,
});

/**
 * Resolve an HTTP status code from a domain error code.
 */
export function statusForErrorCode(code, fallback = HTTP_STATUS.INTERNAL_ERROR) {
  return ERROR_CODE_TO_STATUS[code] ?? fallback;
}

/**
 * Structured domain error carrying a machine-readable code, HTTP status, and details.
 */
export class FlowApiError extends Error {
  constructor(code, message, statusCode = statusForErrorCode(code), details = {}) {
    super(message);
    this.name = 'FlowApiError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        statusCode: this.statusCode,
        details: this.details,
      },
    };
  }
}

/**
 * Convert any thrown error into a normalized HTTP status + JSON body pair.
 */
export function formatErrorResponse(err) {
  if (err instanceof FlowApiError) {
    return {
      statusCode: err.statusCode,
      body: err.toJSON(),
    };
  }

  const statusCode = Number.isInteger(err?.statusCode)
    ? err.statusCode
    : HTTP_STATUS.INTERNAL_ERROR;

  return {
    statusCode,
    body: {
      error: {
        code: err?.code || 'INTERNAL_ERROR',
        message: err?.message || STATUS_DESCRIPTIONS[statusCode] || 'Internal Server Error',
        statusCode,
        details: {},
      },
    },
  };
}
