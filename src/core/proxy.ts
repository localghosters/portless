import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { routeHost } from './router.js';
import type { RouteTable, RouteTarget } from './router.js';

export interface ProxyLogger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const NOOP_LOGGER: ProxyLogger = { debug() {}, info() {}, warn() {}, error() {} };

export interface ProxyOptions {
  host: string;
  /** 0 picks a free port. */
  port: number;
  table: RouteTable;
  domain?: string;
  maxConnections?: number;
  maxHeaderBytes?: number;
  /** Max time for a client to send its request headers. */
  headersTimeoutMs?: number;
  /** Max time to wait for upstream response headers (or the upgrade handshake). 0 disables. */
  upstreamTimeoutMs?: number;
  logger?: ProxyLogger;
}

export interface ProxyStats {
  requests: number;
  upgrades: number;
  active: number;
  proxyErrors: number;
}

// RFC 9110 §7.6.1 hop-by-hop fields. `connection` also names extra fields to strip.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Hostname-routing HTTP/1.1 reverse proxy with WebSocket upgrade support.
 * Depends only on a RouteTable; knows nothing about the CLI, IPC or registry.
 */
export class ProxyServer {
  readonly stats: ProxyStats = { requests: 0, upgrades: 0, active: 0, proxyErrors: 0 };
  private readonly server: http.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly upstreamSockets = new Set<net.Socket>();
  private readonly log: ProxyLogger;
  private readonly domain: string;
  private readonly upstreamTimeoutMs: number;
  private listening = false;

  constructor(private readonly opts: ProxyOptions) {
    this.log = opts.logger ?? NOOP_LOGGER;
    this.domain = opts.domain ?? 'localhost';
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs ?? 30_000;
    const headersTimeoutMs = opts.headersTimeoutMs ?? 15_000;
    this.server = http.createServer({
      maxHeaderSize: opts.maxHeaderBytes ?? 16 * 1024,
      keepAliveTimeout: 5_000,
      requestTimeout: 0,
      // Node only evaluates headersTimeout on this interval (default 30s), which would make
      // the configured timeout meaningless. Check at a fraction of the configured value.
      connectionsCheckingInterval: Math.max(50, Math.min(5_000, Math.floor(headersTimeoutMs / 2))),
      // Lenient HTTP parsing is a smuggling risk: keep Node's strict parser.
      insecureHTTPParser: false,
    });
    this.server.headersTimeout = headersTimeoutMs;
    if (opts.maxConnections) this.server.maxConnections = opts.maxConnections;

    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    this.server.on('request', (req, res) => this.handleRequest(req, res));
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.server.on('clientError', (err, socket) => this.handleClientError(err, socket));
  }

  listen(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      this.server.once('error', onError);
      this.server.listen(this.opts.port, this.opts.host, () => {
        this.server.off('error', onError);
        this.listening = true;
        const a = this.server.address() as net.AddressInfo;
        resolve({ host: a.address, port: a.port });
      });
    });
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo | null)?.port ?? this.opts.port;
  }

  /** Stops accepting connections, lets in-flight work finish for `graceMs`, then destroys what remains. */
  async close(graceMs = 2_000): Promise<void> {
    if (!this.listening) return;
    this.listening = false;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeIdleConnections();
    const timer = setTimeout(() => {
      for (const s of this.sockets) s.destroy();
      for (const s of this.upstreamSockets) s.destroy();
    }, graceMs);
    timer.unref();
    await closed;
    clearTimeout(timer);
  }

  // ---------------------------------------------------------------- requests
  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.stats.requests++;
    this.stats.active++;
    res.on('close', () => {
      this.stats.active--;
    });

    const route = routeHost(req.headers.host, this.opts.table, this.domain);
    switch (route.kind) {
      case 'bad-host':
        return this.sendError(req, res, 400, 'bad-host', 'Bad Request', 'The Host header is missing or malformed.');
      case 'forbidden-host':
        return this.sendError(
          req,
          res,
          403,
          'host-not-allowed',
          'Host not allowed',
          `Portless only serves <name>.${this.domain}. This request used a different host name.`,
        );
      case 'index':
        return this.sendIndex(req, res, route.hostPort);
      case 'unknown-service':
        return this.sendError(
          req,
          res,
          404,
          'unknown-service',
          'No such service',
          `No service is registered for this host name.\n${this.serviceListing(route.hostPort)}`,
        );
      case 'service':
        break;
    }

    const url = req.url ?? '';
    // Origin-form only. Absolute-form/authority-form requests are for forward proxies, which this is not.
    if (!url.startsWith('/')) {
      return this.sendError(req, res, 400, 'bad-request-target', 'Bad Request', 'Unsupported request target.');
    }

    const target = route.target;
    const headers = buildUpstreamHeaders(req, false);
    let upstream: http.ClientRequest;
    try {
      upstream = http.request({
        host: target.host,
        port: target.port,
        method: req.method,
        path: url,
        headers,
        agent: false,
        setHost: false,
      });
    } catch {
      return this.sendError(req, res, 400, 'bad-request', 'Bad Request', 'The request could not be forwarded.');
    }

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (this.upstreamTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        upstream.destroy();
      }, this.upstreamTimeoutMs);
    }

    upstream.on('socket', (s) => {
      this.upstreamSockets.add(s);
      s.on('close', () => this.upstreamSockets.delete(s));
    });

    upstream.on('response', (pres) => {
      if (timer) clearTimeout(timer);
      if (res.destroyed) {
        pres.destroy();
        return;
      }
      try {
        res.writeHead(pres.statusCode ?? 502, pres.statusMessage, filterRawHeaders(pres.rawHeaders, false));
      } catch (e) {
        this.log.warn(`invalid upstream response from ${target.name}: ${(e as Error).message}`);
        pres.destroy();
        this.sendError(req, res, 502, 'bad-gateway', 'Bad Gateway', 'The service sent an invalid response.');
        return;
      }
      pres.on('error', () => res.destroy());
      pres.pipe(res);
    });

    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      this.stats.proxyErrors++;
      const e = classifyUpstreamError(err, target, timedOut);
      this.log.debug(`${req.method} ${target.name}${url} -> ${e.status} (${err.code ?? err.message})`);
      this.sendError(req, res, e.status, e.code, e.title, e.detail, e.status === 503 ? { 'retry-after': '1' } : undefined);
    });

    // If the client goes away before we finish, stop talking to the upstream.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  }

  // ----------------------------------------------------------------- upgrades
  private handleUpgrade(req: http.IncomingMessage, client: Duplex, head: Buffer): void {
    this.stats.upgrades++;
    client.on('error', () => client.destroy());
    const sock = client as net.Socket;

    const route = routeHost(req.headers.host, this.opts.table, this.domain);
    if (route.kind === 'bad-host') return rawError(client, 400, 'Bad Request');
    if (route.kind === 'forbidden-host') return rawError(client, 403, 'Forbidden');
    if (route.kind !== 'service') return rawError(client, 404, 'Not Found');

    const requested = String(req.headers.upgrade ?? '').toLowerCase();
    if (requested !== 'websocket') {
      // Refuse other upgrade protocols (notably h2c) rather than blindly tunnelling them.
      return rawError(client, 501, 'Not Implemented');
    }
    const url = req.url ?? '';
    if (!url.startsWith('/')) return rawError(client, 400, 'Bad Request');

    const target = route.target;
    let upstream: http.ClientRequest;
    try {
      upstream = http.request({
        host: target.host,
        port: target.port,
        method: req.method,
        path: url,
        headers: buildUpstreamHeaders(req, true),
        agent: false,
        setHost: false,
      });
    } catch {
      return rawError(client, 400, 'Bad Request');
    }

    let timer: NodeJS.Timeout | undefined;
    if (this.upstreamTimeoutMs > 0) {
      timer = setTimeout(() => upstream.destroy(Object.assign(new Error('upstream timeout'), { code: 'PORTLESS_TIMEOUT' })), this.upstreamTimeoutMs);
    }
    upstream.on('socket', (s) => {
      this.upstreamSockets.add(s);
      s.on('close', () => this.upstreamSockets.delete(s));
    });

    upstream.on('upgrade', (pres, usock, uhead) => {
      if (timer) clearTimeout(timer);
      usock.on('error', () => client.destroy());
      const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage ?? ''}`.trimEnd()];
      for (let i = 0; i < pres.rawHeaders.length; i += 2) lines.push(`${pres.rawHeaders[i]}: ${pres.rawHeaders[i + 1]}`);
      client.write(lines.join('\r\n') + '\r\n\r\n');
      if (uhead.length) client.write(uhead);
      if (head.length) usock.write(head);
      sock.setTimeout(0);
      sock.setNoDelay(true);
      usock.setTimeout(0);
      usock.setNoDelay(true);
      usock.pipe(client);
      client.pipe(usock);
      const teardown = () => {
        client.destroy();
        usock.destroy();
      };
      client.on('close', teardown);
      usock.on('close', teardown);
    });

    // The service answered the upgrade request with an ordinary response (e.g. 400/426): relay it.
    upstream.on('response', (pres) => {
      if (timer) clearTimeout(timer);
      const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage ?? ''}`.trimEnd()];
      const filtered = filterRawHeaders(pres.rawHeaders, false);
      for (let i = 0; i < filtered.length; i += 2) lines.push(`${filtered[i]}: ${filtered[i + 1]}`);
      lines.push('Connection: close');
      client.write(lines.join('\r\n') + '\r\n\r\n');
      pres.pipe(client);
    });

    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      this.stats.proxyErrors++;
      const e = classifyUpstreamError(err, target, err.code === 'PORTLESS_TIMEOUT');
      this.log.debug(`upgrade ${target.name}${url} -> ${e.status} (${err.code ?? err.message})`);
      rawError(client, e.status, e.title);
    });

    client.on('close', () => upstream.destroy());
    upstream.end();
  }

  private handleClientError(err: NodeJS.ErrnoException, socket: Duplex): void {
    if (!socket.writable || socket.destroyed) {
      socket.destroy();
      return;
    }
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    rawError(socket, status, status === 431 ? 'Request Header Fields Too Large' : status === 408 ? 'Request Timeout' : 'Bad Request');
  }

  // ------------------------------------------------------------------ pages
  private serviceListing(hostPort: number | undefined): string {
    const names = this.opts.table.names();
    if (names.length === 0) return 'No services are registered. Start one with: portless run <name> -- <command>';
    const suffix = hostPort ? `:${hostPort}` : '';
    return 'Registered services:\n' + names.map((n) => `  http://${n}.${this.domain}${suffix}`).join('\n');
  }

  private sendIndex(req: http.IncomingMessage, res: http.ServerResponse, hostPort: number | undefined): void {
    this.respond(req, res, 200, 'index', 'Portless', this.serviceListing(hostPort));
  }

  private sendError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    code: string,
    title: string,
    detail: string,
    extra?: Record<string, string>,
  ): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    this.respond(req, res, status, code, title, detail, extra);
  }

  private respond(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    code: string,
    title: string,
    detail: string,
    extra?: Record<string, string>,
  ): void {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    const body = wantsHtml
      ? `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>` +
        `<body style="font:16px system-ui;max-width:42rem;margin:3rem auto;padding:0 1rem">` +
        `<h1>${esc(title)}</h1><pre style="white-space:pre-wrap">${esc(detail)}</pre>` +
        `<p style="color:#666">Portless (${esc(code)})</p></body>`
      : `${title}\n\n${detail}\n`;
    const bytes = Buffer.from(body, 'utf8');
    res.writeHead(status, {
      'content-type': wantsHtml ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      'content-length': String(bytes.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-portless-error': code,
      connection: status >= 400 ? 'close' : 'keep-alive',
      ...extra,
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  }
}

interface ClassifiedError {
  status: number;
  code: string;
  title: string;
  detail: string;
}

function classifyUpstreamError(err: NodeJS.ErrnoException, target: RouteTarget, timedOut: boolean): ClassifiedError {
  const where = `${target.name} (${target.host}:${target.port})`;
  if (timedOut || err.code === 'PORTLESS_TIMEOUT') {
    return { status: 504, code: 'upstream-timeout', title: 'Gateway Timeout', detail: `${where} did not respond in time.` };
  }
  if (err.code === 'ECONNREFUSED' && target.status === 'starting') {
    return {
      status: 503,
      code: 'service-starting',
      title: 'Service starting',
      detail: `${where} is registered but is not listening yet. Retry in a moment.`,
    };
  }
  if (err.code === 'ECONNREFUSED') {
    return {
      status: 502,
      code: 'upstream-unavailable',
      title: 'Service unavailable',
      detail: `${where} is registered but is not accepting connections. The process may have stopped.`,
    };
  }
  return {
    status: 502,
    code: 'bad-gateway',
    title: 'Bad Gateway',
    detail: `Could not get a valid response from ${where} (${err.code ?? 'error'}).`,
  };
}

/** Builds the header list for the upstream request (flat [k, v, k, v...] preserves duplicates and order). */
export function buildUpstreamHeaders(req: http.IncomingMessage, upgrade: boolean): string[] {
  const out = filterRawHeaders(req.rawHeaders, true);
  const clientIp = req.socket.remoteAddress ?? 'unknown';
  out.push('X-Forwarded-For', clientIp, 'X-Forwarded-Host', String(req.headers.host ?? ''), 'X-Forwarded-Proto', 'http');
  if (upgrade) out.push('Connection', 'Upgrade', 'Upgrade', 'websocket');
  return out;
}

/**
 * Drops hop-by-hop fields, anything named by `Connection`, and (for requests)
 * client-supplied X-Forwarded-* and Expect. Preserves duplicate fields.
 */
function filterRawHeaders(raw: string[], isRequest: boolean): string[] {
  const dropped = new Set<string>();
  for (let i = 0; i < raw.length; i += 2) {
    if ((raw[i] ?? '').toLowerCase() === 'connection') {
      for (const tok of (raw[i + 1] ?? '').split(',')) {
        const t = tok.trim().toLowerCase();
        if (t) dropped.add(t);
      }
    }
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i] as string;
    const v = raw[i + 1] as string;
    const lk = k.toLowerCase();
    // Connection/Upgrade are dropped here and re-added explicitly for validated WebSocket upgrades.
    if (HOP_BY_HOP.has(lk) || dropped.has(lk)) continue;
    if (isRequest && (lk === 'expect' || lk.startsWith('x-forwarded-'))) continue;
    out.push(k, v);
  }
  return out;
}

function rawError(socket: Duplex, status: number, text: string): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const body = `${text}\n`;
  socket.end(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\nX-Portless-Error: ${status}\r\n\r\n${body}`,
  );
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
