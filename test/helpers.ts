import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(prefix = 'pl-'): string {
  // Short path: unix socket paths are limited to ~104 bytes.
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000, what = 'condition'): Promise<NonNullable<T>> {
  const start = Date.now();
  let lastErr: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ''}`);
    }
    await sleep(25);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface TestServer {
  port: number;
  server: http.Server;
  close(): Promise<void>;
}

export function startHttp(handler: http.RequestListener): Promise<TestServer> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        server,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** Returns a TCP port that is currently free (and then released). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: Buffer;
  text: string;
}

/** Sends a request to the proxy at 127.0.0.1:proxyPort with an arbitrary Host header. */
export function request(
  proxyPort: number,
  host: string | undefined,
  pathname = '/',
  opts: { method?: string; headers?: Record<string, string | string[]>; body?: Buffer | string; timeoutMs?: number } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | string[]> = { ...(opts.headers ?? {}) };
    if (host !== undefined) headers['Host'] = host;
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: opts.method ?? 'GET', path: pathname, headers, agent: false, setHost: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, rawHeaders: res.rawHeaders, body, text: body.toString('utf8') });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(opts.timeoutMs ?? 10_000, () => req.destroy(new Error('test request timed out')));
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Writes raw bytes to a port and returns everything received until the peer closes. */
export function rawExchange(port: number, data: string | Buffer, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const s = net.connect(port, '127.0.0.1', () => s.write(data));
    s.on('data', (c: Buffer) => chunks.push(c));
    s.on('error', () => {});
    s.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    s.setTimeout(timeoutMs, () => s.destroy());
  });
}

// ---------------------------------------------------------------- WebSocket
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export interface Frame {
  opcode: number;
  payload: Buffer;
}

export function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  const head: number[] = [0x80 | opcode];
  const m = mask ? 0x80 : 0;
  if (len < 126) head.push(m | len);
  else if (len < 65536) head.push(m | 126, len >> 8, len & 0xff);
  else {
    head.push(m | 127);
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(len));
    head.push(...b);
  }
  if (!mask) return Buffer.concat([Buffer.from(head), payload]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] as number) ^ (key[i % 4] as number);
  return Buffer.concat([Buffer.from(head), key, masked]);
}

export function decodeFrames(buf: Buffer): { frames: Frame[]; rest: Buffer } {
  const frames: Frame[] = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) break;
    const b0 = buf[off] as number;
    const b1 = buf[off + 1] as number;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    let key: Buffer | undefined;
    if (b1 & 0x80) {
      if (buf.length - p < 4) break;
      key = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (key) for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (key[i % 4] as number);
    frames.push({ opcode: b0 & 0x0f, payload });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

export interface WsEchoServer {
  port: number;
  /** headers seen on each upgrade request */
  upgrades: http.IncomingHttpHeaders[];
  close(): Promise<void>;
}

/** Minimal RFC 6455 echo server. "whoami" replies with the Host and X-Forwarded-* headers it saw. */
export function startWsEcho(): Promise<WsEchoServer> {
  return new Promise((resolve) => {
    const upgrades: http.IncomingHttpHeaders[] = [];
    const sockets = new Set<net.Socket>();
    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('upgrade required');
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket as net.Socket);
      socket.on('close', () => sockets.delete(socket as net.Socket));
      socket.on('error', () => {});
      upgrades.push(req.headers);
      if (req.url === '/refuse') {
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno');
        return;
      }
      const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + GUID).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      socket.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const { frames, rest } = decodeFrames(buf);
        buf = Buffer.from(rest);
        for (const f of frames) {
          if (f.opcode === 8) {
            socket.end(encodeFrame(8, f.payload, false));
          } else if (f.opcode === 9) {
            socket.write(encodeFrame(10, f.payload, false));
          } else if (f.opcode === 1 && f.payload.toString() === 'whoami') {
            const h = req.headers;
            socket.write(
              encodeFrame(
                1,
                Buffer.from(JSON.stringify({ host: h.host, xfh: h['x-forwarded-host'], xff: h['x-forwarded-for'], origin: h.origin })),
                false,
              ),
            );
          } else if (f.opcode === 1 || f.opcode === 2) {
            socket.write(encodeFrame(f.opcode, f.payload, false));
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        upgrades,
        close: () =>
          new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
            server.closeAllConnections();
          }),
      });
    });
  });
}

export interface WsClient {
  responseHeaders: http.IncomingHttpHeaders;
  send(data: string | Buffer, opcode?: number): void;
  next(timeoutMs?: number): Promise<Frame>;
  close(): void;
  closed: Promise<void>;
}

export type WsResult =
  | { kind: 'upgraded'; client: WsClient }
  | { kind: 'response'; status: number; text: string; headers: http.IncomingHttpHeaders };

/** WebSocket handshake through the proxy with an arbitrary Host header. */
export function wsConnect(proxyPort: number, host: string, pathname = '/', extraHeaders: Record<string, string> = {}): Promise<WsResult> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: pathname,
      agent: false,
      setHost: false,
      headers: {
        Host: host,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...extraHeaders,
      },
    });
    req.setTimeout(8000, () => req.destroy(new Error('ws handshake timed out')));
    req.on('error', reject);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ kind: 'response', status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('upgrade', (res, socket, head) => {
      const expected = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== expected) return reject(new Error('bad Sec-WebSocket-Accept'));
      let buf: Buffer = Buffer.from(head);
      const queue: Frame[] = [];
      const waiters: Array<(f: Frame) => void> = [];
      const pump = () => {
        const { frames, rest } = decodeFrames(buf);
        buf = Buffer.from(rest);
        for (const f of frames) {
          const w = waiters.shift();
          if (w) w(f);
          else queue.push(f);
        }
      };
      socket.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        pump();
      });
      socket.on('error', () => {});
      const closed = new Promise<void>((r) => socket.on('close', () => r()));
      if (buf.length) pump();
      resolve({
        kind: 'upgraded',
        client: {
          responseHeaders: res.headers,
          send: (data, opcode) => socket.write(encodeFrame(opcode ?? (typeof data === 'string' ? 1 : 2), Buffer.from(data), true)),
          next: (timeoutMs = 5000) =>
            new Promise<Frame>((res2, rej) => {
              const f = queue.shift();
              if (f) return res2(f);
              const t = setTimeout(() => rej(new Error('timed out waiting for ws frame')), timeoutMs);
              waiters.push((fr) => {
                clearTimeout(t);
                res2(fr);
              });
            }),
          close: () => socket.write(encodeFrame(8, Buffer.alloc(0), true)),
          closed,
        },
      });
    });
    req.end();
  });
}
