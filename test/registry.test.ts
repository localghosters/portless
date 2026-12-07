import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceRegistry } from '../src/core/registry.js';
import { PortlessError } from '../src/core/errors.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof PortlessError ? e.code : `non-portless:${(e as Error).message}`;
  }
  return 'no-error';
}

describe('ServiceRegistry', () => {
  test('registers a service with generated unique id and sane defaults', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    const a = r.register({ name: 'frontend', target: '127.0.0.1:5173', source: 'register' });
    assert.match(a.id, /^svc_[a-f0-9]{10}$/);
    assert.equal(a.name, 'frontend');
    assert.equal(a.host, '127.0.0.1');
    assert.equal(a.port, 5173);
    assert.equal(a.status, 'starting');
    assert.equal(a.registeredAt, 1_000_000);
    assert.equal(a.lastSeenAt, 1_000_000);
    assert.equal(a.ttlMs, null);
    assert.deepEqual(a.metadata, {});
    const b = r.register({ name: 'api', port: 8000, host: '127.0.0.1', source: 'register' });
    assert.notEqual(a.id, b.id);
    assert.deepEqual(r.list().map((s) => s.name), ['api', 'frontend']);
  });

  test('prevents duplicate service identifiers', () => {
    const r = new ServiceRegistry();
    r.register({ id: 'svc_abcdef01', name: 'a', target: '3000', source: 'register' });
    assert.equal(code(() => r.register({ id: 'svc_abcdef01', name: 'b', target: '3001', source: 'register' })), 'DUPLICATE_ID');
    assert.equal(r.size, 1, 'failed registration must not leave partial state');
  });

  test('rejects malformed client-supplied ids', () => {
    const r = new ServiceRegistry();
    for (const id of ['', 'abc', 'svc_', 'svc_UPPER', '../x', 'svc_a b c d e f']) {
      assert.equal(code(() => r.register({ id, name: 'a', target: '3000', source: 'register' })), 'INVALID_PARAMS', id);
    }
  });

  test('hostname collisions are explicit errors, not silent overwrites', () => {
    const r = new ServiceRegistry();
    const first = r.register({ name: 'api', target: '4000', source: 'register' });
    assert.equal(code(() => r.register({ name: 'api', target: '4001', source: 'register' })), 'NAME_COLLISION');
    assert.equal(r.find('api')?.port, 4000, 'original registration is untouched');
    const removed: string[] = [];
    r.on('removed', (rec, reason) => removed.push(`${rec.id}:${reason}`));
    const second = r.register({ name: 'api', target: '4001', source: 'register', replace: true });
    assert.equal(r.find('api')?.id, second.id);
    assert.equal(r.find(first.id), undefined);
    assert.deepEqual(removed, [`${first.id}:replaced`]);
  });

  test('collision error carries details about the existing owner', () => {
    const r = new ServiceRegistry();
    const a = r.register({ name: 'api', target: '4000', source: 'register' });
    try {
      r.register({ name: 'api', target: '4001', source: 'register' });
      assert.fail('should throw');
    } catch (e) {
      assert.equal((e as PortlessError).code, 'NAME_COLLISION');
      assert.equal(((e as PortlessError).details as { existingId: string }).existingId, a.id);
    }
  });

  test('deregister by name or id; unknown refs are NOT_FOUND', () => {
    const r = new ServiceRegistry();
    const a = r.register({ name: 'a', target: '3000', source: 'register' });
    r.register({ name: 'b', target: '3001', source: 'register' });
    r.deregister('a');
    assert.equal(r.find('a'), undefined);
    r.deregister(r.find('b')!.id);
    assert.equal(r.size, 0);
    assert.equal(code(() => r.deregister(a.id)), 'NOT_FOUND');
    assert.equal(code(() => r.deregister('nope')), 'NOT_FOUND');
  });

  test('returned records are copies; mutating them does not affect the registry', () => {
    const r = new ServiceRegistry();
    const a = r.register({ name: 'a', target: '3000', source: 'register' });
    a.port = 9;
    a.metadata['x'] = 'y';
    assert.equal(r.find('a')?.port, 3000);
    assert.deepEqual(r.find('a')?.metadata, {});
  });

  test('stale services expire after their TTL and heartbeats extend it', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    const a = r.register({ name: 'a', target: '3000', ttlMs: 10_000, source: 'run' });
    r.register({ name: 'static', target: '3001', source: 'register' });
    c.advance(9_000);
    r.heartbeat(a.id);
    c.advance(9_000);
    assert.deepEqual(r.expireStale(), [], 'heartbeat reset the window');
    c.advance(1_001);
    const events: string[] = [];
    r.on('removed', (rec, why) => events.push(`${rec.name}:${why}`));
    assert.deepEqual(r.expireStale().map((s) => s.name), ['a']);
    assert.deepEqual(events, ['a:expired']);
    assert.equal(r.find('a'), undefined);
    assert.ok(r.find('static'), 'services without a TTL never expire');
    c.advance(10 * 3_600_000);
    assert.deepEqual(r.expireStale(), []);
  });

  test('a lapsed service is never routable even before the sweep runs', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    r.register({ name: 'a', target: '3000', ttlMs: 5_000, source: 'run' });
    assert.ok(r.lookup('a'));
    assert.deepEqual(r.names(), ['a']);
    c.advance(5_001);
    assert.equal(r.lookup('a'), undefined);
    assert.deepEqual(r.names(), []);
    assert.equal(r.size, 1, 'record is still present until swept');
  });

  test('an expired service does not block re-registering its name', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    r.register({ name: 'a', target: '3000', ttlMs: 5_000, source: 'run' });
    c.advance(6_000);
    const b = r.register({ name: 'a', target: '3001', source: 'register' });
    assert.equal(b.port, 3001);
  });

  test('heartbeat for an unknown id is NOT_FOUND (runner re-registers)', () => {
    const r = new ServiceRegistry();
    assert.equal(code(() => r.heartbeat('svc_nope1234')), 'NOT_FOUND');
  });

  test('requestStop flags the service and heartbeat reports it', () => {
    const r = new ServiceRegistry();
    const a = r.register({ name: 'a', target: '3000', ttlMs: 5000, source: 'run' });
    assert.deepEqual(r.heartbeat(a.id), { stopRequested: false });
    r.requestStop('a');
    assert.deepEqual(r.heartbeat(a.id), { stopRequested: true });
    assert.equal(r.find('a')?.status, 'stopping');
  });

  test('status changes emit events only when the status actually changes', () => {
    const r = new ServiceRegistry();
    const a = r.register({ name: 'a', target: '3000', source: 'register' });
    const seen: string[] = [];
    r.on('status', (_rec, s) => seen.push(s));
    r.setStatus(a.id, 'running');
    r.setStatus(a.id, 'running');
    r.setStatus(a.id, 'unreachable');
    assert.deepEqual(seen, ['running', 'unreachable']);
  });

  test('TTL bounds are enforced', () => {
    const r = new ServiceRegistry();
    for (const ttlMs of [0, 999, 3_600_001, 1.5, -5, Number.NaN]) {
      assert.equal(code(() => r.register({ name: 'a', target: '3000', ttlMs, source: 'run' })), 'INVALID_PARAMS', String(ttlMs));
    }
  });

  test('metadata is validated and bounded', () => {
    const r = new ServiceRegistry();
    assert.equal(code(() => r.register({ name: 'a', target: '3000', source: 'register', metadata: { a: 1 as unknown as string } })), 'INVALID_PARAMS');
    assert.equal(code(() => r.register({ name: 'a', target: '3000', source: 'register', metadata: { 'bad key': 'x' } })), 'INVALID_PARAMS');
    assert.equal(code(() => r.register({ name: 'a', target: '3000', source: 'register', metadata: { k: 'x'.repeat(257) } })), 'INVALID_PARAMS');
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
    assert.equal(code(() => r.register({ name: 'a', target: '3000', source: 'register', metadata: many })), 'INVALID_PARAMS');
    const ok = r.register({ name: 'ok', target: '3000', source: 'register', metadata: { framework: 'vite' } });
    assert.deepEqual(ok.metadata, { framework: 'vite' });
  });

  test('enforces the maximum number of services', () => {
    const r = new ServiceRegistry({ maxServices: 2 });
    r.register({ name: 'a', target: '3000', source: 'register' });
    r.register({ name: 'b', target: '3001', source: 'register' });
    assert.equal(code(() => r.register({ name: 'c', target: '3002', source: 'register' })), 'LIMIT_EXCEEDED');
  });

  test('restore() skips invalid and colliding entries instead of trusting them', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    r.register({ name: 'taken', target: '3000', source: 'register' });
    const { restored, skipped } = r.restore([
      { id: 'svc_aaaaaa01', name: 'good', host: '127.0.0.1', port: 5000, source: 'register', ttlMs: null, registeredAt: 42 },
      { id: 'svc_aaaaaa02', name: 'BAD NAME', host: '127.0.0.1', port: 5001, source: 'register' },
      { id: 'svc_aaaaaa03', name: 'evil', host: '10.0.0.5', port: 5002, source: 'register' },
      { id: 'svc_aaaaaa04', name: 'taken', host: '127.0.0.1', port: 5003, source: 'register' },
      { id: 'svc_aaaaaa05', name: 'cfg', host: '127.0.0.1', port: 5004, source: 'config' },
      'garbage',
      null,
    ]);
    assert.equal(restored, 1);
    assert.equal(skipped.length, 6);
    assert.equal(r.find('good')?.registeredAt, 42);
    assert.equal(r.find('evil'), undefined);
    assert.equal(r.find('taken')?.port, 3000);
  });

  test('restored run-services get a fresh heartbeat window', () => {
    const c = clock();
    const r = new ServiceRegistry({ now: c.now });
    r.restore([
      {
        id: 'svc_bbbbbb01',
        name: 'x',
        host: '127.0.0.1',
        port: 5000,
        source: 'run',
        ttlMs: 10_000,
        registeredAt: 1,
        lastSeenAt: 1,
        owner: { runnerPid: 123, command: ['node', 'a.js'], cwd: '/tmp' },
      },
    ]);
    assert.equal(r.find('x')?.lastSeenAt, 1_000_000);
    assert.deepEqual(r.expireStale(), []);
    c.advance(10_001);
    assert.equal(r.expireStale().length, 1, 'and expires if the runner never comes back');
  });

  test('targets must be loopback', () => {
    const r = new ServiceRegistry();
    for (const target of ['10.0.0.1:80', '192.168.1.5:3000', 'example.com:80', '0.0.0.0:3000', '[::]:3000', '8.8.8.8:53']) {
      assert.equal(code(() => r.register({ name: 'x', target, source: 'register' })), 'INVALID_TARGET', target);
    }
    assert.equal(code(() => r.register({ name: 'x', host: '10.0.0.1', port: 80, source: 'register' })), 'INVALID_TARGET');
  });
});
