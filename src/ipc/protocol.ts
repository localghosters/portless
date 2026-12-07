import { PortlessError } from '../core/errors.js';
import type { ErrorCode } from '../core/errors.js';

/** Wire format: one JSON object per line (NDJSON) over a local stream socket. */
export const MAX_LINE_BYTES = 1024 * 1024;

export interface IpcRequest {
  id: number;
  token?: string;
  method: string;
  params?: unknown;
}

export type IpcResponse =
  | { id: number | null; ok: true; result: unknown }
  | { id: number | null; ok: false; error: { code: ErrorCode; message: string; details?: unknown } };

/** Incremental newline splitter with a hard cap on line length. */
export class LineReader {
  private buf = '';
  constructor(private readonly maxBytes = MAX_LINE_BYTES) {}

  /** Returns complete lines. Throws PortlessError(INVALID_REQUEST) if a line exceeds the cap. */
  push(chunk: string): string[] {
    this.buf += chunk;
    const lines: string[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (Buffer.byteLength(line) > this.maxBytes) throw tooLarge();
      if (line.trim() !== '') lines.push(line);
    }
    if (this.buf.length > this.maxBytes) throw tooLarge();
    return lines;
  }
}

function tooLarge(): PortlessError {
  return new PortlessError('INVALID_REQUEST', 'request exceeds the maximum message size');
}

export function encode(msg: IpcRequest | IpcResponse): string {
  return JSON.stringify(msg) + '\n';
}

export function okResponse(id: number | null, result: unknown): IpcResponse {
  return { id, ok: true, result };
}

export function errResponse(id: number | null, e: unknown): IpcResponse {
  if (e instanceof PortlessError) {
    return { id, ok: false, error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
  }
  // Never leak internals (paths, stack traces) to the peer.
  return { id, ok: false, error: { code: 'INTERNAL', message: 'internal error' } };
}

/** Parses and shape-checks a request line. Throws INVALID_REQUEST. */
export function parseRequest(line: string): IpcRequest {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    throw new PortlessError('INVALID_REQUEST', 'malformed JSON');
  }
  const r = v as Partial<IpcRequest>;
  if (typeof r !== 'object' || r === null || Array.isArray(r)) throw new PortlessError('INVALID_REQUEST', 'request must be an object');
  if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id)) throw new PortlessError('INVALID_REQUEST', 'request.id must be an integer');
  if (typeof r.method !== 'string' || r.method.length === 0 || r.method.length > 64) throw new PortlessError('INVALID_REQUEST', 'request.method must be a string');
  if (r.token !== undefined && typeof r.token !== 'string') throw new PortlessError('INVALID_REQUEST', 'request.token must be a string');
  return { id: r.id, method: r.method, ...(r.token !== undefined ? { token: r.token } : {}), ...(r.params !== undefined ? { params: r.params } : {}) };
}
