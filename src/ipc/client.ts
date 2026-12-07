import net from 'node:net';
import { PortlessError } from '../core/errors.js';
import type { ErrorCode } from '../core/errors.js';
import { LineReader, encode } from './protocol.js';
import type { IpcResponse } from './protocol.js';

export interface IpcCallOptions {
  address: string;
  token?: string;
  timeoutMs?: number;
}

let nextId = 1;

/** One request, one response, then the connection is closed. Robust across daemon restarts. */
export function ipcCall<T = unknown>(opts: IpcCallOptions, method: string, params?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const sock = net.connect({ path: opts.address });
    sock.setEncoding('utf8');
    const reader = new LineReader();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      fn();
    };
    sock.setTimeout(opts.timeoutMs ?? 5000, () => finish(() => reject(new PortlessError('TIMEOUT', `daemon did not answer '${method}' in time`))));
    sock.once('connect', () => sock.write(encode({ id, method, ...(opts.token ? { token: opts.token } : {}), ...(params !== undefined ? { params } : {}) })));
    sock.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') {
        finish(() => reject(new PortlessError('DAEMON_NOT_RUNNING', 'the Portless daemon is not running (start it with: portless start)')));
      } else {
        finish(() => reject(new PortlessError('INTERNAL', `cannot talk to the daemon: ${e.message}`)));
      }
    });
    sock.on('close', () => finish(() => reject(new PortlessError('INTERNAL', 'daemon closed the connection without answering'))));
    sock.on('data', (chunk: string) => {
      let lines: string[];
      try {
        lines = reader.push(chunk);
      } catch (e) {
        return finish(() => reject(e));
      }
      for (const line of lines) {
        let msg: IpcResponse;
        try {
          msg = JSON.parse(line) as IpcResponse;
        } catch {
          return finish(() => reject(new PortlessError('INTERNAL', 'daemon sent an unreadable response')));
        }
        if (msg.id !== id && msg.id !== null) continue;
        if (msg.ok) return finish(() => resolve(msg.result as T));
        const err = msg.error;
        return finish(() => reject(new PortlessError(err.code as ErrorCode, err.message, err.details)));
      }
    });
  });
}
