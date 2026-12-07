import type { ProxyLogger } from '../core/proxy.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

export function createLogger(write: (line: string) => void, level: LogLevel = 'info'): ProxyLogger {
  const emit = (l: Exclude<LogLevel, 'silent'>, msg: string) => {
    if (ORDER[l] < ORDER[level]) return;
    // Strip control characters so log content cannot forge extra lines or escape sequences.
    write(`${new Date().toISOString()} ${l.toUpperCase().padEnd(5)} ${msg.replace(/[\r\n\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')}\n`);
  };
  return {
    debug: (m) => emit('debug', m),
    info: (m) => emit('info', m),
    warn: (m) => emit('warn', m),
    error: (m) => emit('error', m),
  };
}

export const silentLogger: ProxyLogger = createLogger(() => {}, 'silent');
