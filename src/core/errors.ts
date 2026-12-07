export type ErrorCode =
  | 'INVALID_NAME'
  | 'INVALID_TARGET'
  | 'INVALID_PARAMS'
  | 'INVALID_REQUEST'
  | 'DUPLICATE_ID'
  | 'NAME_COLLISION'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'LIMIT_EXCEEDED'
  | 'DAEMON_NOT_RUNNING'
  | 'DAEMON_ALREADY_RUNNING'
  | 'CONFIG_INVALID'
  | 'UNSAFE_PATH'
  | 'TIMEOUT'
  | 'INTERNAL';

/** Error with a stable machine-readable code; safe to serialise over IPC. */
export class PortlessError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'PortlessError';
    this.code = code;
    this.details = details;
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
