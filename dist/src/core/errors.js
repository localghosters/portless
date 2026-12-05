/** Error with a stable machine-readable code; safe to serialise over IPC. */
export class PortlessError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.name = 'PortlessError';
        this.code = code;
        this.details = details;
    }
}
export function errorMessage(e) {
    return e instanceof Error ? e.message : String(e);
}
//# sourceMappingURL=errors.js.map