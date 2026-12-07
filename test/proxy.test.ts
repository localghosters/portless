import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { ProxyServer } from '../src/core/proxy.js';
import type { ProxyOptions } from '../src/core/proxy.js';
import { ServiceRegistry } from '../src/core/registry.js';
import type { ServiceStatus } from '../src/core/registry.js';
import { startHttp, startWsEcho, request, rawExchange, wsConnect, freePort, sleep, waitFor } from './helpers.js';
import type { TestServer } from './helpers.js';

async function setup(opts: Partial<ProxyOptions> = {}) {
  const registry = new ServiceRegistry();
  const proxy = new ProxyServer({ host: '127.0.0.1', port: 0, table: registry, ...opts });
  const { port } = await proxy.listen();
  return {
    registry,
    proxy,
    port,
    add(name: string, target: { port: number }, status: ServiceStatus = 'running') {
      const rec = registry.register({ name, host: '127.0.0.1', port: target.port, source: 'register' });
      registry.setStatus(rec.id, status);
      return rec;
    },
  };
}

describe('routing and forwarding', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  let frontend: TestServer;
  let api: TestServer;
  const seen: Array<{ who: string; method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = [];

  const echo = (who: string): http.RequestListener => (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ who, method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ who, method: req.method, url: req.url, body: Buffer.concat(chunks).toString() }));
    });
  };

  before(async () => {
    frontend = await startHttp(echo('frontend'));
    api = await startHttp(echo('api'));
    h = await setup();
    h.add('frontend', frontend);
    h.add('api', api);
  });
  after(async () => {
    await h.proxy.close(200);
    await frontend.close();
    await api.close();
  });

  test('two services are reachable simultaneously by hostname', async () => {
    const [a, b] = await Promise.all([request(h.port, 'frontend.localhost:1355', '/'), request(h.port, 'api.localhost:1355', '/')]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(JSON.parse(a.text).who, 'frontend');
    assert.equal(JSON.parse(b.text).who, 'api');
  });

  test('method, path, query and body are forwarded unchanged', async () => {
    const r = await request(h.port, 'api.localhost', '/v1/items?x=1&y=a%20b', { method: 'PUT', body: '{"k":"v"}', headers: { 'content-type': 'application/json' } });
    const j = JSON.parse(r.text);
    assert.equal(j.method, 'PUT');
    assert.equal(j.url, '/v1/items?x=1&y=a%20b');
    assert.equal(j.body, '{"k":"v"}');
  });

  test('original Host is preserved and X-Forwarded-* headers are set', async () => {
    seen.length = 0;
    await request(h.port, 'api.localhost:1355', '/');
    const hdr = seen[0]!.headers;
    assert.equal(hdr.host, 'api.localhost:1355');
    assert.equal(hdr['x-forwarded-host'], 'api.localhost:1355');
    assert.equal(hdr['x-forwarded-proto'], 'http');
    assert.match(String(hdr['x-forwarded-for']), /127\.0\.0\.1|::1/);
  });

  test('client-supplied X-Forwarded-* headers are replaced, not trusted', async () => {
    seen.length = 0;
    await request(h.port, 'api.localhost', '/', { headers: { 'X-Forwarded-For': '6.6.6.6', 'X-Forwarded-Host': 'evil.com', 'X-Forwarded-Proto': 'https' } });
    const hdr = seen[0]!.headers;
    assert.doesNotMatch(String(hdr['x-forwarded-for']), /6\.6\.6\.6/);
    assert.equal(hdr['x-forwarded-host'], 'api.localhost');
    assert.equal(hdr['x-forwarded-proto'], 'http');
  });

  test('hop-by-hop headers (and those named by Connection) are not forwarded', async () => {
    seen.length = 0;
    await request(h.port, 'api.localhost', '/', {
      headers: { Connection: 'x-secret-hop, keep-alive', 'X-Secret-Hop': 'leak', 'Keep-Alive': 'timeout=5', TE: 'trailers', 'Proxy-Authorization': 'Basic abc', 'X-Normal': 'kept' },
    });
    const hdr = seen[0]!.headers;
    assert.equal(hdr['x-secret-hop'], undefined);
    assert.equal(hdr['keep-alive'], undefined);
    assert.equal(hdr['te'], undefined);
    assert.equal(hdr['proxy-authorization'], undefined);
    assert.equal(hdr['x-normal'], 'kept');
  });

  test('Expect: 100-continue requests complete and body arrives', async () => {
    const r = await request(h.port, 'api.localhost', '/up', { method: 'POST', body: 'payload', headers: { Expect: '100-continue' } });
    assert.equal(JSON.parse(r.text).body, 'payload');
  });

  test('HEAD requests return headers without a body', async () => {
    const r = await request(h.port, 'api.localhost', '/', { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.text, '');
  });

  test('an unregistered service name gets 404 listing the registered ones', async () => {
    const r = await request(h.port, 'ghost.localhost:1355', '/');
    assert.equal(r.status, 404);
    assert.equal(r.headers['x-portless-error'], 'unknown-service');
    assert.match(r.text, /http:\/\/api\.localhost:1355/);
    assert.match(r.text, /http:\/\/frontend\.localhost:1355/);
  });

  test('bare localhost lists services', async () => {
    const r = await request(h.port, 'localhost:1355', '/');
    assert.equal(r.status, 200);
    assert.match(r.text, /frontend\.localhost/);
  });

  test('foreign Host headers are refused and never reach an upstream (DNS rebinding)', async () => {
    seen.length = 0;
    for (const host of ['evil.example.com', 'api.localhost.evil.com', '127.0.0.1:1355', 'api.local']) {
      const r = await request(h.port, host, '/');
      assert.equal(r.status, 403, host);
      assert.equal(r.headers['x-portless-error'], 'host-not-allowed');
    }
    assert.equal(seen.length, 0, 'upstreams were not contacted');
  });

  test('malformed Host headers are 400', async () => {
    const out = await rawExchange(h.port, 'GET / HTTP/1.1\r\nHost: a b.localhost\r\n\r\n');
    assert.match(out, /^HTTP\/1\.1 400 /);
  });

  test('absolute-form request targets are rejected', async () => {
    seen.length = 0;
    const out = await rawExchange(h.port, 'GET http://evil.com/x HTTP/1.1\r\nHost: api.localhost\r\n\r\n');
    assert.match(out, /^HTTP\/1\.1 400 /);
    assert.equal(seen.length, 0);
  });

  test('error pages escape reflected content in HTML', async () => {
    const r = await request(h.port, '"><script>.localhost', '/', { headers: { Accept: 'text/html' } });
    assert.doesNotMatch(r.text, /<script>/);
    const r2 = await request(h.port, 'ghost.localhost', '/<script>alert(1)</script>', { headers: { Accept: 'text/html' } });
    assert.equal(r2.status, 404);
    assert.doesNotMatch(r2.text, /<script>alert/);
    assert.match(String(r2.headers['content-type']), /text\/html/);
    assert.equal(r2.headers['x-content-type-options'], 'nosniff');
  });

  test('changes to the registry take effect on the next request', async () => {
    const extra = await startHttp((_q, s) => void s.end('extra-1'));
    const rec = h.add('dyn', extra);
    assert.equal((await request(h.port, 'dyn.localhost', '/')).text, 'extra-1');
    h.registry.deregister(rec.id);
    assert.equal((await request(h.port, 'dyn.localhost', '/')).status, 404);
    const extra2 = await startHttp((_q, s) => void s.end('extra-2'));
    h.add('dyn', extra2);
    assert.equal((await request(h.port, 'dyn.localhost', '/')).text, 'extra-2');
    await extra.close();
    await extra2.close();
    h.registry.deregister('dyn');
  });
});

describe('response fidelity', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  let up: TestServer;
  before(async () => {
    up = await startHttp((req, res) => {
      switch (req.url) {
        case '/cookies':
          res.writeHead(200, ['Set-Cookie', 'a=1; Path=/', 'Set-Cookie', 'b=2; HttpOnly', 'Keep-Alive', 'timeout=5', 'X-Custom', 'yes']);
          return void res.end('ok');
        case '/teapot':
          res.writeHead(418, "I'm a teapot");
          return void res.end('short and stout');
        case '/204':
          res.writeHead(204);
          return void res.end();
        case '/redirect':
          res.writeHead(302, { Location: '/elsewhere' });
          return void res.end();
        case '/chunked': {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('one,');
          setTimeout(() => res.write('two,'), 30);
          setTimeout(() => res.end('three'), 60);
          return;
        }
        case '/big':
          res.writeHead(200, { 'content-length': String(3 * 1024 * 1024) });
          return void res.end(Buffer.alloc(3 * 1024 * 1024, 0x61));
        default:
          res.writeHead(200);
          return void res.end('default');
      }
    });
    h = await setup();
    h.add('svc', up);
  });
  after(async () => {
    await h.proxy.close(200);
    await up.close();
  });

  test('duplicate Set-Cookie headers are preserved; hop-by-hop response headers are dropped', async () => {
    const r = await request(h.port, 'svc.localhost', '/cookies');
    const cookies: string[] = [];
    for (let i = 0; i < r.rawHeaders.length; i += 2) if (r.rawHeaders[i]!.toLowerCase() === 'set-cookie') cookies.push(r.rawHeaders[i + 1]!);
    assert.deepEqual(cookies, ['a=1; Path=/', 'b=2; HttpOnly']);
    assert.equal(r.headers['x-custom'], 'yes');
    assert.equal(r.headers['keep-alive'], undefined);
  });

  test('status codes and reason phrases pass through', async () => {
    const t = await request(h.port, 'svc.localhost', '/teapot');
    assert.equal(t.status, 418);
    assert.equal(t.text, 'short and stout');
    assert.equal((await request(h.port, 'svc.localhost', '/204')).status, 204);
    const red = await request(h.port, 'svc.localhost', '/redirect');
    assert.equal(red.status, 302);
    assert.equal(red.headers.location, '/elsewhere', 'redirects are not followed');
  });

  test('streamed (chunked) responses arrive intact', async () => {
    const r = await request(h.port, 'svc.localhost', '/chunked');
    assert.equal(r.text, 'one,two,three');
  });

  test('large responses arrive intact', async () => {
    const r = await request(h.port, 'svc.localhost', '/big');
    assert.equal(r.body.length, 3 * 1024 * 1024);
    assert.ok(r.body.every((b) => b === 0x61));
  });
});

describe('request bodies', () => {
  test('a multi-megabyte upload is streamed through intact', async () => {
    const up = await startHttp((req, res) => {
      const hash = crypto.createHash('sha256');
      let n = 0;
      req.on('data', (c: Buffer) => {
        hash.update(c);
        n += c.length;
      });
      req.on('end', () => res.end(JSON.stringify({ n, sha: hash.digest('hex') })));
    });
    const h = await setup();
    h.add('upload', up);
    const payload = crypto.randomBytes(8 * 1024 * 1024);
    const r = await request(h.port, 'upload.localhost', '/', { method: 'POST', body: payload, headers: { 'content-type': 'application/octet-stream' } });
    const j = JSON.parse(r.text);
    assert.equal(j.n, payload.length);
    assert.equal(j.sha, crypto.createHash('sha256').update(payload).digest('hex'));
    await h.proxy.close(200);
    await up.close();
  });

  test('chunked request bodies (no content-length) are forwarded', async () => {
    const up = await startHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => res.end(`${req.headers['transfer-encoding'] ?? 'none'}|${Buffer.concat(chunks)}`));
    });
    const h = await setup();
    h.add('chunky', up);
    const r = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/', agent: false, setHost: false, headers: { Host: 'chunky.localhost' } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve(b));
      });
      req.on('error', reject);
      req.write('part1-');
      setTimeout(() => req.end('part2'), 40);
    });
    assert.equal(r, 'chunked|part1-part2');
    await h.proxy.close(200);
    await up.close();
  });
});

describe('concurrency', () => {
  test('hundreds of concurrent requests to two services are routed without cross-talk', async () => {
    const mk = (who: string) =>
      startHttp((req, res) => {
        const delay = Math.floor(Math.random() * 25);
        setTimeout(() => res.end(`${who}:${req.url}`), delay);
      });
    const [a, b] = await Promise.all([mk('A'), mk('B')]);
    const h = await setup();
    h.add('a', a);
    h.add('b', b);
    const N = 400;
    const jobs = Array.from({ length: N }, (_, i) => {
      const svc = i % 2 === 0 ? 'a' : 'b';
      return request(h.port, `${svc}.localhost`, `/req-${i}`).then((r) => ({ i, svc, r }));
    });
    const results = await Promise.all(jobs);
    for (const { i, svc, r } of results) {
      assert.equal(r.status, 200);
      assert.equal(r.text, `${svc.toUpperCase()}:/req-${i}`);
    }
    assert.equal(h.proxy.stats.requests, N);
    await waitFor(() => h.proxy.stats.active === 0, 2000, 'active requests to drain');
    await h.proxy.close(200);
    await Promise.all([a.close(), b.close()]);
  });

  test('a slow upstream does not block other services', async () => {
    const slow = await startHttp((_q, res) => setTimeout(() => res.end('slow'), 600));
    const fast = await startHttp((_q, res) => res.end('fast'));
    const h = await setup();
    h.add('slow', slow);
    h.add('fast', fast);
    const t0 = Date.now();
    const slowP = request(h.port, 'slow.localhost', '/');
    const fastR = await request(h.port, 'fast.localhost', '/');
    const fastMs = Date.now() - t0;
    assert.equal(fastR.text, 'fast');
    assert.ok(fastMs < 400, `fast service answered in ${fastMs}ms while slow was pending`);
    assert.equal((await slowP).text, 'slow');
    await h.proxy.close(200);
    await Promise.all([slow.close(), fast.close()]);
  });
});

describe('upstream failures', () => {
  test('stopped service (connection refused) is a 502, not a hang or crash', async () => {
    const port = await freePort();
    const h = await setup();
    h.add('dead', { port }, 'running');
    const r = await request(h.port, 'dead.localhost', '/');
    assert.equal(r.status, 502);
    assert.equal(r.headers['x-portless-error'], 'upstream-unavailable');
    assert.match(r.text, /not accepting connections/);
    assert.equal(h.proxy.stats.proxyErrors, 1);
    await h.proxy.close(200);
  });

  test('a service that is still starting gets 503 with Retry-After', async () => {
    const port = await freePort();
    const h = await setup();
    h.add('booting', { port }, 'starting');
    const r = await request(h.port, 'booting.localhost', '/');
    assert.equal(r.status, 503);
    assert.equal(r.headers['retry-after'], '1');
    assert.equal(r.headers['x-portless-error'], 'service-starting');
    await h.proxy.close(200);
  });

  test('a service that comes up later is reachable without re-registering', async () => {
    const port = await freePort();
    const h = await setup();
    h.add('late', { port });
    assert.equal((await request(h.port, 'late.localhost', '/')).status, 502);
    const srv = http.createServer((_q, s) => s.end('finally'));
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r));
    assert.equal((await request(h.port, 'late.localhost', '/')).text, 'finally');
    srv.close();
    srv.closeAllConnections();
    await h.proxy.close(200);
  });

  test('an upstream that never answers produces 504 after the configured timeout', async () => {
    const hang = await startHttp(() => {});
    const h = await setup({ upstreamTimeoutMs: 250 });
    h.add('hang', hang);
    const t0 = Date.now();
    const r = await request(h.port, 'hang.localhost', '/');
    assert.equal(r.status, 504);
    assert.equal(r.headers['x-portless-error'], 'upstream-timeout');
    assert.ok(Date.now() - t0 < 2000);
    await h.proxy.close(200);
    await hang.close();
  });

  test('an upstream that closes the socket without responding is a 502', async () => {
    const rude = await startHttp((req) => req.socket.destroy());
    const h = await setup();
    h.add('rude', rude);
    const r = await request(h.port, 'rude.localhost', '/');
    assert.equal(r.status, 502);
    await h.proxy.close(200);
    await rude.close();
  });

  test('an upstream that dies mid-response terminates the client response and the proxy keeps serving', async () => {
    const dying = await startHttp((req, res) => {
      if (req.url === '/ok') return void res.end('alive');
      res.writeHead(200, { 'content-length': '1000' });
      res.write('partial');
      setTimeout(() => req.socket.destroy(), 20);
    });
    const h = await setup();
    h.add('dying', dying);
    const outcome = await request(h.port, 'dying.localhost', '/x', { timeoutMs: 3000 }).then(
      (r) => `resolved:${r.body.length}`,
      (e: Error) => `rejected:${e.message}`,
    );
    assert.doesNotMatch(outcome, /^resolved:1000$/);
    assert.equal((await request(h.port, 'dying.localhost', '/ok')).text, 'alive');
    await h.proxy.close(200);
    await dying.close();
  });

  test('when the client disconnects, the upstream request is cancelled', async () => {
    let upstreamClosed = false;
    const up = await startHttp((req, res) => {
      res.on('close', () => (upstreamClosed = true));
      req.socket.on('close', () => (upstreamClosed = true));
      // never respond
    });
    const h = await setup({ upstreamTimeoutMs: 0 });
    h.add('cancel', up);
    const req = http.request({ host: '127.0.0.1', port: h.port, path: '/', agent: false, setHost: false, headers: { Host: 'cancel.localhost' } });
    req.on('error', () => {});
    req.end();
    await sleep(100);
    req.destroy();
    await waitFor(() => upstreamClosed, 2000, 'upstream to observe the cancellation');
    await h.proxy.close(200);
    await up.close();
  });
});

describe('malformed traffic and limits', () => {
  test('garbage bytes get 400 and do not crash the proxy', async () => {
    const h = await setup();
    const out = await rawExchange(h.port, '\x00\x01\x02 not http at all\r\n\r\n');
    assert.match(out, /^HTTP\/1\.1 400 /);
    assert.equal((await request(h.port, 'localhost', '/')).status, 200, 'still serving');
    await h.proxy.close(200);
  });

  test('oversized headers get 431', async () => {
    const h = await setup({ maxHeaderBytes: 8 * 1024 });
    const out = await rawExchange(h.port, `GET / HTTP/1.1\r\nHost: localhost\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`);
    assert.match(out, /^HTTP\/1\.1 431 /);
    assert.equal((await request(h.port, 'localhost', '/')).status, 200);
    await h.proxy.close(200);
  });

  test('conflicting Content-Length / Transfer-Encoding (smuggling attempt) is rejected', async () => {
    const seen: string[] = [];
    const up = await startHttp((req, res) => {
      seen.push(req.url ?? '');
      res.end('x');
    });
    const h = await setup();
    h.add('smug', up);
    const out = await rawExchange(
      h.port,
      'POST / HTTP/1.1\r\nHost: smug.localhost\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: smug.localhost\r\n\r\n',
    );
    assert.doesNotMatch(out, /smuggled/);
    assert.ok(!seen.includes('/smuggled'), 'second request must not reach upstream');
    await h.proxy.close(200);
    await up.close();
  });

  test('a client that never finishes its headers is disconnected (headers timeout)', async () => {
    const h = await setup({ headersTimeoutMs: 300 });
    const t0 = Date.now();
    const out = await new Promise<string>((resolve) => {
      const s = net.connect(h.port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: localhost\r\nX-Slow: '));
      let data = '';
      s.on('data', (d) => (data += d));
      s.on('close', () => resolve(data));
      s.on('error', () => {});
      setTimeout(() => s.destroy(), 4000);
    });
    // The test's own fallback destroys the socket at 4000ms; finishing earlier proves the proxy did it.
    assert.ok(Date.now() - t0 < 3000, 'connection should be closed by the proxy, not by the test fallback');
    assert.ok(out === '' || /^HTTP\/1\.1 408 /.test(out), `unexpected response: ${out.slice(0, 40)}`);
    await h.proxy.close(200);
  });
});

describe('WebSocket', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  let ws1: Awaited<ReturnType<typeof startWsEcho>>;
  let ws2: Awaited<ReturnType<typeof startWsEcho>>;
  before(async () => {
    ws1 = await startWsEcho();
    ws2 = await startWsEcho();
    h = await setup();
    h.add('one', ws1);
    h.add('two', ws2);
  });
  after(async () => {
    await h.proxy.close(200);
    await ws1.close();
    await ws2.close();
  });

  test('upgrades are tunnelled: text, binary and ping/pong round-trip', async () => {
    const res = await wsConnect(h.port, 'one.localhost:1355');
    assert.equal(res.kind, 'upgraded');
    if (res.kind !== 'upgraded') return;
    const c = res.client;
    assert.equal(c.responseHeaders.upgrade, 'websocket');
    c.send('hello');
    const t = await c.next();
    assert.equal(t.opcode, 1);
    assert.equal(t.payload.toString(), 'hello');
    const bin = crypto.randomBytes(1000);
    c.send(bin);
    const b = await c.next();
    assert.equal(b.opcode, 2);
    assert.ok(b.payload.equals(bin));
    c.send(Buffer.from('p'), 9);
    const pong = await c.next();
    assert.equal(pong.opcode, 10);
    c.close();
    await c.closed;
  });

  test('large frames (>64KB) survive the tunnel', async () => {
    const res = await wsConnect(h.port, 'one.localhost');
    assert.equal(res.kind, 'upgraded');
    if (res.kind !== 'upgraded') return;
    const big = crypto.randomBytes(300_000);
    res.client.send(big);
    const echoed = await res.client.next(8000);
    assert.ok(echoed.payload.equals(big));
    res.client.close();
    await res.client.closed;
  });

  test('the upstream sees the original Host and forwarding headers', async () => {
    const res = await wsConnect(h.port, 'two.localhost:1355', '/', { Origin: 'http://two.localhost:1355' });
    assert.equal(res.kind, 'upgraded');
    if (res.kind !== 'upgraded') return;
    res.client.send('whoami');
    const who = JSON.parse((await res.client.next()).payload.toString());
    assert.equal(who.host, 'two.localhost:1355');
    assert.equal(who.xfh, 'two.localhost:1355');
    assert.equal(who.origin, 'http://two.localhost:1355');
    assert.match(who.xff, /127\.0\.0\.1|::1/);
    res.client.close();
    await res.client.closed;
  });

  test('many concurrent sockets to two services stay isolated', async () => {
    const conns = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const svc = i % 2 ? 'one' : 'two';
        const r = await wsConnect(h.port, `${svc}.localhost`);
        assert.equal(r.kind, 'upgraded');
        if (r.kind !== 'upgraded') throw new Error('no upgrade');
        return { i, c: r.client };
      }),
    );
    await Promise.all(
      conns.map(async ({ i, c }) => {
        c.send(`msg-${i}`);
        assert.equal((await c.next()).payload.toString(), `msg-${i}`);
      }),
    );
    for (const { c } of conns) c.close();
    await Promise.all(conns.map(({ c }) => c.closed));
    assert.ok(ws1.upgrades.length >= 20 && ws2.upgrades.length >= 20);
  });

  test('a refused upgrade (non-101 response) is relayed to the client', async () => {
    const r = await wsConnect(h.port, 'one.localhost', '/refuse');
    assert.equal(r.kind, 'response');
    if (r.kind === 'response') {
      assert.equal(r.status, 403);
      assert.equal(r.text, 'no');
    }
  });

  test('upgrade to a dead upstream is 502', async () => {
    const port = await freePort();
    h.add('wsdead', { port });
    const r = await wsConnect(h.port, 'wsdead.localhost');
    assert.equal(r.kind, 'response');
    if (r.kind === 'response') assert.equal(r.status, 502);
    h.registry.deregister('wsdead');
  });

  test('upgrade to an unknown service is 404 and foreign hosts are 403', async () => {
    const a = await wsConnect(h.port, 'nobody.localhost');
    assert.equal(a.kind === 'response' && a.status, 404);
    const b = await wsConnect(h.port, 'evil.example.com');
    assert.equal(b.kind === 'response' && b.status, 403);
  });

  test('non-WebSocket upgrade protocols (e.g. h2c) are refused', async () => {
    const out = await rawExchange(h.port, 'GET / HTTP/1.1\r\nHost: one.localhost\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAoAAAAAIAAAAA\r\n\r\n');
    assert.match(out, /^HTTP\/1\.1 501 /);
  });

  test('closing the proxy tears down open tunnels', async () => {
    const wsx = await startWsEcho();
    const h2 = await setup();
    h2.add('x', wsx);
    const r = await wsConnect(h2.port, 'x.localhost');
    assert.equal(r.kind, 'upgraded');
    if (r.kind !== 'upgraded') return;
    r.client.send('ping-me');
    await r.client.next();
    const t0 = Date.now();
    await h2.proxy.close(300);
    await Promise.race([r.client.closed, sleep(3000).then(() => assert.fail('tunnel stayed open after proxy.close()'))]);
    assert.ok(Date.now() - t0 < 2500);
    await wsx.close();
  });
});

describe('lifecycle', () => {
  test('close() lets an in-flight request finish before shutting down', async () => {
    const up = await startHttp((_q, res) => setTimeout(() => res.end('done'), 200));
    const h = await setup();
    h.add('slowish', up);
    const inflight = request(h.port, 'slowish.localhost', '/');
    await sleep(50);
    const closing = h.proxy.close(2000);
    assert.equal((await inflight).text, 'done');
    await closing;
    await assert.rejects(request(h.port, 'slowish.localhost', '/', { timeoutMs: 500 }));
    await up.close();
  });

  test('listen() on a port that is in use rejects with EADDRINUSE', async () => {
    const h = await setup();
    const registry = new ServiceRegistry();
    const second = new ProxyServer({ host: '127.0.0.1', port: h.port, table: registry });
    await assert.rejects(second.listen(), (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE');
    await h.proxy.close(200);
  });
});
