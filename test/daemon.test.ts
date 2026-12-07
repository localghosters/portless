import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Daemon } from '../src/daemon/daemon.js';
import { loadConfig } from '../src/config/config.js';
import { ipcCall } from '../src/ipc/client.js';
import { readToken, homePaths, ensureSecureDir } from '../src/daemon/paths.js';
import { endpointAddress } from '../src/ipc/endpoint.js';
import { PortlessError } from '../src/core/errors.js';
import { startHttp, request, tmpDir, rmDir, waitFor, sleep, rawExchange, freePort } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function boot(opts: { home?: string; env?: Record<string, string>; toml?: string } = {}) {
  const home = opts.home ?? tmpDir();
  const cwd = tmpDir('plc-');
  if (opts.toml) fs.writeFileSync(path.join(cwd, 'portless.toml'), opts.toml);
  const config = loadConfig({ cwd, env: { PORTLESS_PORT: '0', PORTLESS_HEALTH_INTERVAL_MS: '100', ...(opts.env ?? {}) } });
  const daemon = new Daemon({ home, config });
  await daemon.start();
  const token = readToken(homePaths(home).token);
  const call = <T = any>(method: string, params?: unknown) => ipcCall<T>({ address: daemon.address, token }, method, params);
  cleanups.push(async () => {
    await daemon.stop();
    if (!opts.home) rmDir(home);
    rmDir(cwd);
  });
  return { daemon, home, token, call, port: daemon.proxyPort };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof PortlessError ? e.code : `other:${(e as Error).message}`;
  }
  return 'no-error';
};

describe('daemon control interface', () => {
  test('ping works without a token; every other method requires one', async () => {
    const d = await boot();
    assert.deepEqual(await ipcCall({ address: d.daemon.address }, 'ping'), { pong: true });
    for (const m of ['status', 'list']) assert.equal(await codeOf(ipcCall({ address: d.daemon.address }, m)), 'UNAUTHORIZED', m);
    assert.equal(await codeOf(ipcCall({ address: d.daemon.address }, 'register', { name: 'x', target: '3000' })), 'UNAUTHORIZED');
    assert.equal(await codeOf(ipcCall({ address: d.daemon.address, token: 'f'.repeat(64) }, 'status')), 'UNAUTHORIZED');
    assert.equal((await d.call('list')).services.length, 0, 'unauthenticated register did not create anything');
  });

  test('home directory is 0700, socket and token are 0600 (POSIX)', { skip: process.platform === 'win32' }, async () => {
    const d = await boot();
    const mode = (f: string) => fs.statSync(f).mode & 0o777;
    assert.equal(mode(d.home), 0o700);
    assert.equal(mode(d.daemon.address), 0o600);
    assert.equal(mode(homePaths(d.home).token), 0o600);
  });

  test('malformed, oversized and unknown requests are rejected without killing the server', async () => {
    const d = await boot();
    const talk = (payload: string) =>
      new Promise<string>((resolve) => {
        const s = net.connect({ path: d.daemon.address }, () => s.write(payload));
        let out = '';
        s.on('data', (c) => (out += c));
        s.on('close', () => resolve(out));
        s.on('error', () => resolve(out));
        setTimeout(() => s.destroy(), 800);
      });
    assert.match(await talk('this is not json\n'), /INVALID_REQUEST/);
    assert.match(await talk('{"id":"x","method":"ping"}\n'), /INVALID_REQUEST/);
    assert.match(await talk('[1,2]\n'), /INVALID_REQUEST/);
    assert.match(await talk(JSON.stringify({ id: 1, token: d.token, method: 'nope' }) + '\n'), /unknown method/);
    assert.match(await talk(JSON.stringify({ id: 1, token: d.token, method: 'inspect', params: [] }) + '\n'), /INVALID_PARAMS/);
    assert.match(await talk('x'.repeat(2 * 1024 * 1024)), /maximum message size/);
    assert.deepEqual(await ipcCall({ address: d.daemon.address }, 'ping'), { pong: true });
  });

  test('internal errors never leak details to the client', async () => {
    const d = await boot();
    d.daemon.registry.register = () => {
      throw new Error('secret /etc/passwd stack detail');
    };
    try {
      await d.call('register', { name: 'x', target: '3000' });
      assert.fail('expected error');
    } catch (e) {
      assert.equal((e as PortlessError).code, 'INTERNAL');
      assert.doesNotMatch((e as Error).message, /secret|passwd/);
    }
  });

  test('register validates names and targets (invalid hostnames, SSRF, self-loop)', async () => {
    const d = await boot();
    for (const name of ['Bad', 'a.b', '', '-x', 'x y']) assert.equal(await codeOf(d.call('register', { name, target: '3000' })), 'INVALID_NAME', name);
    for (const target of ['10.0.0.1:80', 'example.com:80', '169.254.169.254:80', 'x']) {
      assert.equal(await codeOf(d.call('register', { name: 'ok', target })), 'INVALID_TARGET', target);
    }
    assert.equal(await codeOf(d.call('register', { name: 'loop', target: `127.0.0.1:${d.port}` })), 'INVALID_TARGET');
    assert.equal(await codeOf(d.call('register', { name: 'loop', host: 'localhost', port: d.port })), 'INVALID_TARGET');
    assert.equal(await codeOf(d.call('register', { name: 'loop', target: String(d.port) })), 'INVALID_TARGET');
    assert.equal(await codeOf(d.call('register', { name: 'ok', target: '3000', source: 'config' })), 'no-error', 'source=config is downgraded, never honoured');
    assert.equal((await d.call('inspect', { ref: 'ok' })).source, 'register');
  });

  test('registered services are routable, health-checked and inspectable', async () => {
    const d = await boot();
    const up = await startHttp((_q, res) => res.end('hello from up'));
    cleanups.push(() => up.close());
    const svc = await d.call('register', { name: 'web', target: `127.0.0.1:${up.port}` });
    assert.equal(svc.status, 'starting');
    assert.equal(svc.url, `http://web.localhost:${d.port}`);
    assert.equal((await request(d.port, `web.localhost:${d.port}`, '/')).text, 'hello from up');
    await waitFor(async () => (await d.call('inspect', { ref: 'web' })).status === 'running', 3000, 'health monitor to mark running');
    assert.equal((await d.call('inspect', { ref: svc.id })).name, 'web');
    const st = await d.call('status');
    assert.equal(st.proxy.port, d.port);
    assert.equal(st.services.total, 1);
    assert.equal(st.services.byStatus.running, 1);
    assert.equal(st.pid, process.pid);
  });

  test('a service that stops listening becomes unreachable, and recovers when it returns', async () => {
    const d = await boot();
    const port = await freePort();
    const start = () =>
      new Promise<net.Server>((r) => {
        const s = net.createServer((c) => c.end());
        s.listen(port, '127.0.0.1', () => r(s));
      });
    let s = await start();
    await d.call('register', { name: 'flap', target: String(port) });
    await waitFor(async () => (await d.call('inspect', { ref: 'flap' })).status === 'running', 3000, 'running');
    await new Promise((r) => s.close(r));
    await waitFor(async () => (await d.call('inspect', { ref: 'flap' })).status === 'unreachable', 3000, 'unreachable');
    assert.equal((await request(d.port, 'flap.localhost', '/')).status, 502);
    s = await start();
    await waitFor(async () => (await d.call('inspect', { ref: 'flap' })).status === 'running', 3000, 'running again');
    s.close();
  });

  test('a never-reachable service stays "starting" within the grace period and answers 503', async () => {
    const d = await boot();
    const port = await freePort();
    await d.call('register', { name: 'slowboot', target: String(port) });
    await sleep(350);
    assert.equal((await d.call('inspect', { ref: 'slowboot' })).status, 'starting');
    assert.equal((await request(d.port, 'slowboot.localhost', '/')).status, 503);
  });

  test('name collisions surface as NAME_COLLISION; --force replaces', async () => {
    const d = await boot();
    await d.call('register', { name: 'api', target: '4000' });
    assert.equal(await codeOf(d.call('register', { name: 'api', target: '4001' })), 'NAME_COLLISION');
    const r = await d.call('register', { name: 'api', target: '4001', replace: true });
    assert.equal(r.port, 4001);
  });

  test('stale registrations (no heartbeat) are removed automatically; heartbeats keep them alive', async () => {
    const d = await boot();
    const alive = await d.call('register', { name: 'alive', target: '3001', ttlMs: 1000, source: 'run', owner: { runnerPid: process.pid, command: ['x'], cwd: '/' } });
    await d.call('register', { name: 'ghost', target: '3002', ttlMs: 1000, source: 'run', owner: { runnerPid: 999999, command: ['x'], cwd: '/' } });
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      await d.call('heartbeat', { id: alive.id });
      await sleep(250);
    }
    const names = (await d.call('list')).services.map((s: { name: string }) => s.name);
    assert.deepEqual(names, ['alive']);
    assert.equal((await request(d.port, 'ghost.localhost', '/')).status, 404);
    assert.equal(await codeOf(d.call('heartbeat', { id: 'svc_unknown123' })), 'NOT_FOUND');
  });

  test('stop: supervised services are flagged for their runner; others are deregistered; force removes', async () => {
    const d = await boot();
    const owner = { runnerPid: process.pid, command: ['x'], cwd: '/' };
    const managed = await d.call('register', { name: 'managed', target: '3001', ttlMs: 10000, source: 'run', owner });
    const plain = await d.call('register', { name: 'plain', target: '3002' });
    assert.deepEqual(await d.call('stop', { ref: 'plain' }), { name: 'plain', id: plain.id, stopping: false });
    assert.equal(await codeOf(d.call('inspect', { ref: 'plain' })), 'NOT_FOUND');
    assert.deepEqual(await d.call('stop', { ref: 'managed' }), { name: 'managed', id: managed.id, stopping: true });
    assert.equal((await d.call('inspect', { ref: 'managed' })).status, 'stopping');
    assert.deepEqual(await d.call('heartbeat', { id: managed.id }), { stopRequested: true });
    assert.deepEqual(await d.call('stop', { ref: 'managed', force: true }), { name: 'managed', id: managed.id, stopping: false });
    assert.equal((await d.call('list')).services.length, 0);
    assert.equal(await codeOf(d.call('stop', { ref: 'nope' })), 'NOT_FOUND');
  });

  test('stopAll handles every service', async () => {
    const d = await boot();
    await d.call('register', { name: 'a', target: '3001' });
    await d.call('register', { name: 'b', target: '3002' });
    const r = await d.call('stopAll');
    assert.equal(r.results.length, 2);
    assert.equal((await d.call('list')).services.length, 0);
  });

  test('shutdown over IPC emits shutdown-requested after replying', async () => {
    const d = await boot();
    const got = new Promise<void>((r) => d.daemon.once('shutdown-requested', () => r()));
    assert.deepEqual(await d.call('shutdown'), { ok: true });
    await got;
  });
});

describe('static services from configuration', () => {
  test('are registered at startup, never expire, and cannot be persisted', async () => {
    const up = await startHttp((_q, res) => res.end('static-ok'));
    cleanups.push(() => up.close());
    const d = await boot({ toml: `[services.docs]\ntarget = "127.0.0.1:${up.port}"\n` });
    const svc = await d.call('inspect', { ref: 'docs' });
    assert.equal(svc.source, 'config');
    assert.equal(svc.ttlMs, null);
    assert.equal((await request(d.port, 'docs.localhost', '/')).text, 'static-ok');
    await sleep(300);
    d.daemon.registry.expireStale();
    assert.ok(await d.call('inspect', { ref: 'docs' }));
    await d.daemon.stop();
    const saved = JSON.parse(fs.readFileSync(homePaths(d.home).state, 'utf8'));
    assert.deepEqual(saved.services, [], 'config-defined services are re-derived from config, not stored');
  });
});

describe('lifecycle, persistence and recovery', () => {
  test('graceful stop removes the socket and pid file; registrations survive a restart', async () => {
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    const a = await boot({ home });
    await a.call('register', { name: 'keep', target: '3001', metadata: { team: 'core' } });
    await a.call('register', { name: 'run-svc', target: '3002', ttlMs: 5000, source: 'run', owner: { runnerPid: process.pid, command: ['node', 'x.js'], cwd: '/tmp' } });
    await a.daemon.stop();
    assert.equal(fs.existsSync(a.daemon.address), false, 'socket removed');
    assert.equal(fs.existsSync(homePaths(home).pid), false, 'pid file removed');
    assert.equal(await codeOf(ipcCall({ address: a.daemon.address }, 'ping')), 'DAEMON_NOT_RUNNING');

    const b = await boot({ home });
    const list = (await b.call('list')).services;
    assert.deepEqual(list.map((s: { name: string }) => s.name), ['keep', 'run-svc']);
    assert.deepEqual(list[0].metadata, { team: 'core' });
    assert.equal(list[1].owner.runnerPid, process.pid);
    assert.deepEqual((await b.call('status')).warnings, []);
  });

  test('a second daemon on the same home refuses to start and does not disturb the first', async () => {
    const a = await boot();
    const cfg = loadConfig({ cwd: tmpDir('plc-'), env: { PORTLESS_PORT: '0' } });
    const second = new Daemon({ home: a.home, config: cfg });
    await assert.rejects(second.start(), (e: PortlessError) => e.code === 'DAEMON_ALREADY_RUNNING');
    assert.deepEqual(await a.call('ping'), { pong: true });
    assert.ok(fs.existsSync(a.daemon.address));
  });

  test('proxy port already in use fails with a clear error and leaves no control socket behind', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    cleanups.push(() => void blocker.close());
    const port = (blocker.address() as net.AddressInfo).port;
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    const cfg = loadConfig({ cwd: tmpDir('plc-'), env: { PORTLESS_PORT: String(port) } });
    const d = new Daemon({ home, config: cfg });
    await assert.rejects(d.start(), /already in use/);
    assert.equal(fs.existsSync(endpointAddress(home)), false);
  });

  test('a stale control socket from a crashed daemon is cleaned up on start', { skip: process.platform === 'win32' }, async () => {
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    ensureSecureDir(home);
    const sock = endpointAddress(home);
    // Bind a Unix socket in a process that exits without unlinking it: exactly what a SIGKILLed daemon leaves.
    const r = spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])', sock]);
    assert.equal(r.status, 0, String(r.stderr));
    assert.ok(fs.existsSync(sock));
    assert.equal(await codeOf(ipcCall({ address: sock }, 'ping')), 'DAEMON_NOT_RUNNING');
    const d = await boot({ home });
    assert.deepEqual(await d.call('ping'), { pong: true });
  });

  test('refuses to remove a non-socket file sitting at the control socket path', { skip: process.platform === 'win32' }, async () => {
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    ensureSecureDir(home);
    fs.writeFileSync(endpointAddress(home), 'precious');
    const cfg = loadConfig({ cwd: tmpDir('plc-'), env: { PORTLESS_PORT: '0' } });
    await assert.rejects(new Daemon({ home, config: cfg }).start(), (e: PortlessError) => e.code === 'UNSAFE_PATH');
    assert.equal(fs.readFileSync(endpointAddress(home), 'utf8'), 'precious');
  });

  test('a corrupt state file is moved aside and the daemon starts clean with a warning', async () => {
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    ensureSecureDir(home);
    fs.writeFileSync(homePaths(home).state, '{ this is not json');
    const d = await boot({ home });
    assert.equal((await d.call('list')).services.length, 0);
    assert.match((await d.call('status')).warnings[0], /unreadable.*moved to/);
    assert.ok(fs.readdirSync(home).some((f) => f.startsWith('state.json.corrupt-')));
  });

  test('tampered state (invalid names, non-loopback targets) is not trusted on restore', async () => {
    const home = tmpDir();
    cleanups.push(() => rmDir(home));
    ensureSecureDir(home);
    fs.writeFileSync(
      homePaths(home).state,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        services: [
          { id: 'svc_aaaaaaaa01', name: 'fine', host: '127.0.0.1', port: 5000, source: 'register', ttlMs: null },
          { id: 'svc_aaaaaaaa02', name: 'exfil', host: '169.254.169.254', port: 80, source: 'register', ttlMs: null },
          { id: 'svc_aaaaaaaa03', name: '../../etc', host: '127.0.0.1', port: 80, source: 'register', ttlMs: null },
        ],
      }),
    );
    const d = await boot({ home });
    assert.deepEqual((await d.call('list')).services.map((s: { name: string }) => s.name), ['fine']);
    assert.equal((await d.call('status')).warnings.length, 2);
  });

  test('refuses a home directory that is a symlink', { skip: process.platform === 'win32' }, async () => {
    const real = tmpDir();
    const link = path.join(tmpDir(), 'home-link');
    fs.symlinkSync(real, link);
    cleanups.push(() => rmDir(real));
    const cfg = loadConfig({ cwd: tmpDir('plc-'), env: { PORTLESS_PORT: '0' } });
    await assert.rejects(new Daemon({ home: link, config: cfg }).start(), (e: PortlessError) => e.code === 'UNSAFE_PATH');
  });

  test('stop() tears down in-flight work within the grace period', async () => {
    const d = await boot();
    const hang = await startHttp(() => {});
    cleanups.push(() => hang.close());
    await d.call('register', { name: 'hang', target: String(hang.port) });
    const pending = request(d.port, 'hang.localhost', '/', { timeoutMs: 6000 }).then(() => 'resolved', () => 'closed');
    await sleep(100);
    const t0 = Date.now();
    await d.daemon.stop();
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(await pending, 'closed');
    assert.match(await rawExchange(d.port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n', 300), /^$/);
  });
});

describe('control endpoint addressing', () => {
  test('address format per platform (pure function; says nothing about Windows runtime behaviour)', () => {
    assert.equal(endpointAddress('/tmp/x', 'linux'), '/tmp/x/portless.sock');
    assert.equal(endpointAddress('/tmp/x', 'darwin'), '/tmp/x/portless.sock');
    const win = endpointAddress('C:\\Users\\Me\\AppData\\Local\\portless', 'win32');
    assert.match(win, /^\\\\\.\\pipe\\portless-[A-Za-z0-9_-]+-[a-f0-9]{12}$/);
    assert.notEqual(win, endpointAddress('C:\\other\\home', 'win32'), 'different homes get different pipes');
    assert.equal(win, endpointAddress('c:\\users\\me\\appdata\\local\\PORTLESS', 'win32'), 'Windows paths are case-insensitive');
  });
});
