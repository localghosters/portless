import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { ServiceRegistry } from '../src/core/registry.js';
import { HealthMonitor, probePort } from '../src/daemon/health.js';
import { freePort } from './helpers.js';

describe('HealthMonitor', () => {
  test('starting -> unreachable only after the startup grace period; running -> unreachable immediately', async () => {
    let t = 1_000_000;
    const reg = new ServiceRegistry({ now: () => t });
    const dead = await freePort();
    reg.register({ name: 'boot', host: '127.0.0.1', port: dead, source: 'register' });
    const mon = new HealthMonitor({ registry: reg, intervalMs: 1000, startupGraceMs: 30_000, now: () => t });

    await mon.tick();
    assert.equal(reg.find('boot')?.status, 'starting');
    t += 29_000;
    await mon.tick();
    assert.equal(reg.find('boot')?.status, 'starting', 'still within grace');
    t += 2_000;
    await mon.tick();
    assert.equal(reg.find('boot')?.status, 'unreachable', 'grace elapsed');

    // a listening service becomes running, and drops to unreachable as soon as it stops
    const srv = net.createServer((c) => c.end());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as net.AddressInfo).port;
    reg.register({ name: 'live', host: '127.0.0.1', port, source: 'register' });
    await mon.tick();
    assert.equal(reg.find('live')?.status, 'running');
    await new Promise((r) => srv.close(r));
    await mon.tick();
    assert.equal(reg.find('live')?.status, 'unreachable');
  });

  test('tick() sweeps expired registrations and leaves stopping services alone', async () => {
    let t = 0;
    const reg = new ServiceRegistry({ now: () => t });
    const port = await freePort();
    reg.register({ name: 'gone', host: '127.0.0.1', port, ttlMs: 2000, source: 'run' });
    const s = reg.register({ name: 'stopping', host: '127.0.0.1', port, source: 'register' });
    reg.requestStop(s.id);
    const mon = new HealthMonitor({ registry: reg, intervalMs: 1000, now: () => t });
    t += 2500;
    await mon.tick();
    assert.equal(reg.find('gone'), undefined);
    assert.equal(reg.find('stopping')?.status, 'stopping');
  });

  test('probePort reports false for a closed port without hanging', async () => {
    const t0 = Date.now();
    const ok = await probePort('127.0.0.1', await freePort(), 200);
    assert.equal(ok, false);
    assert.ok(Date.now() - t0 < 1500);
  });
});
