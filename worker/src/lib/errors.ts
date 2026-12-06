/** Error envelope helpers shared by every route. */

export type ApiErrorStatus =
  | 400
  | 401
  | 403
  | 404
  | 409
  | 410
  | 413
  | 415
  | 422
  | 429
  | 500
  | 502;

export class ApiError extends Error {
  readonly status: ApiErrorStatus;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: ApiErrorStatus, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function validationError(details: unknown): never {
  throw new ApiError(
    422,
    "VALIDATION_ERROR",
    "One or more fields are invalid.",
    details,
  );
}

/** True when a D1/SQLite error is a UNIQUE constraint violation on `needle`. */
export function isUniqueViolation(error: unknown, needle: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  return (
    lower.includes("unique constraint failed") &&
    lower.includes(needle.toLowerCase())
  );
}
