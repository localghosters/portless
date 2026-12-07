import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validateServiceName, parseTarget, parseHostHeader, isLoopbackHost } from '../src/core/validate.js';
import { routeHost } from '../src/core/router.js';
import type { RouteTable } from '../src/core/router.js';

describe('service names', () => {
  test('accepts valid DNS labels', () => {
    for (const n of ['a', 'frontend', 'api-v2', 'x1', '0day', 'a'.repeat(63), 'my-long-service-name']) {
      assert.equal(validateServiceName(n), n);
    }
  });

  test('rejects invalid hostnames', () => {
    const bad: unknown[] = [
      '', ' ', 'Frontend', 'API', '-a', 'a-', '-', 'a_b', 'a.b', 'a b', 'a/b', '../x', 'a\u0000b', 'a\nb',
      'a'.repeat(64), 'ünï', 'xn--abc', 'ab--cd', 'a@b', 'a:80', 'a%20b', '*', '*.a',
      'localhost.', null, undefined, 42, {}, [],
    ];
    for (const n of bad) {
      assert.throws(() => validateServiceName(n), (e: Error) => (e as { code?: string }).code === 'INVALID_NAME', `should reject ${JSON.stringify(n)}`);
    }
  });

  test('suggests the lowercase form instead of silently rewriting', () => {
    assert.throws(() => validateServiceName('Frontend'), /try 'frontend'/);
  });

  test('error text for hostile input contains only printable ASCII', () => {
    try {
      validateServiceName('\u001b[31mred\u0007' + 'x'.repeat(100));
      assert.fail('should throw');
    } catch (e) {
      assert.match((e as Error).message, /^[\x20-\x7e]+$/);
    }
  });
});

describe('targets', () => {
  test('parses supported forms', () => {
    assert.deepEqual(parseTarget('5173'), { host: '127.0.0.1', port: 5173 });
    assert.deepEqual(parseTarget(':5173'), { host: '127.0.0.1', port: 5173 });
    assert.deepEqual(parseTarget('127.0.0.1:8000'), { host: '127.0.0.1', port: 8000 });
    assert.deepEqual(parseTarget('127.5.5.5:8000'), { host: '127.5.5.5', port: 8000 });
    assert.deepEqual(parseTarget('LOCALHOST:3000'), { host: 'localhost', port: 3000 });
    assert.deepEqual(parseTarget('[::1]:3000'), { host: '::1', port: 3000 });
    assert.deepEqual(parseTarget('http://localhost:3000'), { host: 'localhost', port: 3000 });
    assert.deepEqual(parseTarget('http://127.0.0.1:3000/'), { host: '127.0.0.1', port: 3000 });
  });

  test('rejects non-loopback destinations (SSRF protection)', () => {
    for (const t of [
      '10.0.0.1:80', '192.168.0.1:80', '169.254.169.254:80', 'example.com:80', '0.0.0.0:80', '[::]:80',
      '8.8.8.8:53', '128.0.0.1:80', 'localhost.evil.com:80', '127.0.0.1.evil.com:80', '[::ffff:10.0.0.1]:80',
    ]) {
      assert.throws(() => parseTarget(t), (e: Error) => (e as { code?: string }).code === 'INVALID_TARGET', t);
    }
  });

  test('rejects malformed targets and odd ports', () => {
    for (const t of [
      '', '   ', 'abc', ':', 'localhost', 'localhost:', 'localhost:abc', 'localhost:0', 'localhost:65536', 'localhost:-1',
      'localhost:1.5', 'localhost:99999999', 'https://localhost:3000', 'ftp://localhost:21', 'http://localhost:3000/path',
      'user:pw@localhost:3000', 'localhost:3000?x=1', 'localhost:3000#x', 'localhost :3000', '[::1', '[::1]3000', 'a:b:c',
      'localhost:3000\r\nHost: evil', null, undefined, 3000, {},
    ]) {
      assert.throws(() => parseTarget(t), (e: Error) => (e as { code?: string }).code === 'INVALID_TARGET', JSON.stringify(t));
    }
  });

  test('isLoopbackHost', () => {
    assert.ok(isLoopbackHost('localhost'));
    assert.ok(isLoopbackHost('127.0.0.1'));
    assert.ok(isLoopbackHost('127.255.255.254'));
    assert.ok(isLoopbackHost('::1'));
    assert.ok(!isLoopbackHost('0.0.0.0'));
    assert.ok(!isLoopbackHost('::'));
    assert.ok(!isLoopbackHost('127.0.0'));
    assert.ok(!isLoopbackHost('127.0.0.256'));
  });
});

describe('Host header parsing', () => {
  test('valid forms', () => {
    assert.deepEqual(parseHostHeader('frontend.localhost'), { hostname: 'frontend.localhost' });
    assert.deepEqual(parseHostHeader('Frontend.LOCALHOST:1355'), { hostname: 'frontend.localhost', port: 1355 });
    assert.deepEqual(parseHostHeader('frontend.localhost.:80'), { hostname: 'frontend.localhost', port: 80 });
    assert.deepEqual(parseHostHeader('[::1]:1355'), { hostname: '::1', port: 1355 });
    assert.deepEqual(parseHostHeader('127.0.0.1:1355'), { hostname: '127.0.0.1', port: 1355 });
  });

  test('malformed values are null', () => {
    for (const h of [
      undefined, '', ':80', 'a b.localhost', 'a.localhost:', 'a.localhost:abc', 'a.localhost:99999', 'a..localhost',
      'a.localhost:80:90', '[::1', '[zzz]:80', 'a@b.localhost', 'a/b.localhost', 'a.localhost\r\nX: y', 'é.localhost',
      'x'.repeat(300), '.', '[::1]x',
    ]) {
      assert.equal(parseHostHeader(h as string | undefined), null, JSON.stringify(h));
    }
  });
});

describe('routeHost', () => {
  const table: RouteTable = {
    lookup: (n) => (n === 'frontend' || n === 'api' ? { name: n, host: '127.0.0.1', port: n === 'api' ? 8000 : 5173, status: 'running' } : undefined),
    names: () => ['api', 'frontend'],
  };

  test('routes by hostname, ignoring port and case', () => {
    const r = routeHost('FrontEnd.localhost:1355', table);
    assert.equal(r.kind, 'service');
    if (r.kind === 'service') {
      assert.equal(r.target.port, 5173);
      assert.equal(r.hostPort, 1355);
    }
    const a = routeHost('api.localhost', table);
    assert.equal(a.kind === 'service' && a.target.port, 8000);
  });

  test('bare localhost is the index', () => {
    assert.equal(routeHost('localhost:1355', table).kind, 'index');
  });

  test('unknown services under .localhost are 404-class', () => {
    assert.equal(routeHost('nope.localhost', table).kind, 'unknown-service');
    assert.equal(routeHost('a.b.localhost', table).kind, 'unknown-service');
    assert.equal(routeHost('frontend.api.localhost', table).kind, 'unknown-service', 'no suffix-matching surprises');
    assert.equal(routeHost('_x.localhost', table).kind, 'unknown-service');
  });

  test('foreign hosts are refused (DNS-rebinding defence)', () => {
    for (const h of ['evil.example.com', 'frontend.localhost.evil.com', 'localhost.evil.com', 'frontend.local', '127.0.0.1:1355', '[::1]:1355', 'xlocalhost', 'frontend-localhost']) {
      assert.equal(routeHost(h, table).kind, 'forbidden-host', h);
    }
  });

  test('missing or malformed host is bad-host', () => {
    assert.equal(routeHost(undefined, table).kind, 'bad-host');
    assert.equal(routeHost('a b', table).kind, 'bad-host');
  });
});
