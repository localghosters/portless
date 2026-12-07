import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { PortlessError } from '../core/errors.js';
import { LineReader, encode, errResponse, okResponse, parseRequest } from './protocol.js';
import type { IpcResponse } from './protocol.js';
import type { ProxyLogger } from '../core/proxy.js';

export type IpcHandler = (method: string, params: unknown) => Promise<unknown> | unknown;

export interface IpcServerOptions {
  address: string;
  token: string;
  handler: IpcHandler;
  /** Methods callable without a token (kept minimal: liveness only). */
  unauthenticated?: string[];
  logger?: ProxyLogger;
  idleTimeoutMs?: number;
  maxConnections?: number;
}

/**
 * Local control server. Every method except the explicitly unauthenticated
 * ones requires the shared secret: reaching the socket is not enough, because
 * another local process must not be treated as trusted.
 */
export class IpcServer {
  private readonly server = net.createServer();
  private readonly conns = new Set<net.Socket>();
  private readonly tokenHash: Buffer;
  private readonly open = new Set<string>();

  constructor(private readonly opts: IpcServerOptions) {
    this.tokenHash = hash(opts.token);
    for (const m of opts.unauthenticated ?? []) this.open.add(m);
    this.server.maxConnections = opts.maxConnections ?? 64;
    this.server.on('connection', (s) => this.onConnection(s));
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onErr = (e: Error) => reject(e);
      this.server.once('error', onErr);
      this.server.listen({ path: this.opts.address }, () => {
        this.server.off('error', onErr);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.opts.address, 0o600);
          } catch (e) {
            this.opts.logger?.warn(`could not restrict socket permissions: ${(e as Error).message}`);
          }
        }
        resolve();
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      for (const c of this.conns) c.destroy();
    });
  }

  private onConnection(sock: net.Socket): void {
    this.conns.add(sock);
    sock.on('close', () => this.conns.delete(sock));
    sock.on('error', () => sock.destroy());
    sock.setEncoding('utf8');
    sock.setTimeout(this.opts.idleTimeoutMs ?? 30_000, () => sock.destroy());
    const reader = new LineReader();
    sock.on('data', (chunk: string) => {
      let lines: string[];
      try {
        lines = reader.push(chunk);
      } catch (e) {
        sock.end(encode(errResponse(null, e)));
        return;
      }
      for (const line of lines) void this.handleLine(sock, line);
    });
  }

  private async handleLine(sock: net.Socket, line: string): Promise<void> {
    let id: number | null = null;
    let response: IpcResponse;
    try {
      const req = parseRequest(line);
      id = req.id;
      if (!this.open.has(req.method) && !this.authorised(req.token)) {
        throw new PortlessError('UNAUTHORIZED', 'missing or invalid control token');
      }
      response = okResponse(id, await this.opts.handler(req.method, req.params));
    } catch (e) {
      if (!(e instanceof PortlessError)) this.opts.logger?.error(`ipc handler failure: ${(e as Error).stack ?? e}`);
      response = errResponse(id, e);
    }
    if (!sock.destroyed) sock.write(encode(response));
  }

  private authorised(token: string | undefined): boolean {
    if (typeof token !== 'string') return false;
    return crypto.timingSafeEqual(hash(token), this.tokenHash);
  }
}

function hash(s: string): Buffer {
  return crypto.createHash('sha256').update(s).digest();
}
