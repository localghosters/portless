import { PortlessError } from '../core/errors.js';
/** Wire format: one JSON object per line (NDJSON) over a local stream socket. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** Incremental newline splitter with a hard cap on line length. */
export class LineReader {
    maxBytes;
    buf = '';
    constructor(maxBytes = MAX_LINE_BYTES) {
        this.maxBytes = maxBytes;
    }
    /** Returns complete lines. Throws PortlessError(INVALID_REQUEST) if a line exceeds the cap. */
    push(chunk) {
        this.buf += chunk;
        const lines = [];
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
            const line = this.buf.slice(0, idx);
            this.buf = this.buf.slice(idx + 1);
            if (Buffer.byteLength(line) > this.maxBytes)
                throw tooLarge();
            if (line.trim() !== '')
                lines.push(line);
        }
        if (this.buf.length > this.maxBytes)
            throw tooLarge();
        return lines;
    }
}
function tooLarge() {
    return new PortlessError('INVALID_REQUEST', 'request exceeds the maximum message size');
}
export function encode(msg) {
    return JSON.stringify(msg) + '\n';
}
export function okResponse(id, result) {
    return { id, ok: true, result };
}
export function errResponse(id, e) {
    if (e instanceof PortlessError) {
        return { id, ok: false, error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
    }
    // Never leak internals (paths, stack traces) to the peer.
    return { id, ok: false, error: { code: 'INTERNAL', message: 'internal error' } };
}
/** Parses and shape-checks a request line. Throws INVALID_REQUEST. */
export function parseRequest(line) {
    let v;
    try {
        v = JSON.parse(line);
    }
    catch {
        throw new PortlessError('INVALID_REQUEST', 'malformed JSON');
    }
    const r = v;
    if (typeof r !== 'object' || r === null || Array.isArray(r))
        throw new PortlessError('INVALID_REQUEST', 'request must be an object');
    if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id))
        throw new PortlessError('INVALID_REQUEST', 'request.id must be an integer');
    if (typeof r.method !== 'string' || r.method.length === 0 || r.method.length > 64)
        throw new PortlessError('INVALID_REQUEST', 'request.method must be a string');
    if (r.token !== undefined && typeof r.token !== 'string')
        throw new PortlessError('INVALID_REQUEST', 'request.token must be a string');
    return { id: r.id, method: r.method, ...(r.token !== undefined ? { token: r.token } : {}), ...(r.params !== undefined ? { params: r.params } : {}) };
}
//# sourceMappingURL=protocol.js.map