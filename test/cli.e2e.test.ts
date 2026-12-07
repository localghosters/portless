import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir, rmDir, waitFor, sleep, freePort, request } from './helpers.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'main.js');

interface Env {
  home: string;
  port: number;
  env: NodeJS.ProcessEnv;
}

const envs: Env[] = [];
const runners: ChildProcess[] = [];
let fixtureDir: string;
let serverJs: string;

before(() => {
  fixtureDir = tmpDir('plfx-');
  serverJs = path.join(fixtureDir, 'server.cjs');
  // A tiny HTTP service: answers "<label>|<PORT>|<HOST>|<name>|<url>|<extra args>" and exits cleanly on SIGTERM/SIGINT.
  fs.writeFileSync(
    serverJs,
    `const http=require('http');
const port=Number(process.env.PORT); const label=process.argv[2]||'svc';
http.createServer((q,s)=>s.end([label,process.env.PORT,process.env.HOST,process.env.PORTLESS_NAME,process.env.PORTLESS_URL,process.argv.slice(3).join(' ')].join('|')))
  .listen(port,process.env.HOST||'127.0.0.1',()=>console.log('fixture up on '+port));
for (const sig of ['SIGTERM','SIGINT']) process.on(sig,()=>process.exit(0));`,
  );
});

function sweepFixtureProcesses(): void {
  // Orphans are expected after SIGKILL tests (a hard-killed runner cannot stop its child); never leak them.
  spawnSync('pkill', ['-f', fixtureDir]);
}

after(() => {
  sweepFixtureProcesses();
  rmDir(fixtureDir);
});

afterEach(async () => {
  const live = runners.splice(0).filter((r) => r.exitCode === null);
  for (const r of live) r.kill('SIGTERM');
  await Promise.race([Promise.all(live.map((r) => new Promise((res) => r.once('exit', res)))), sleep(3000)]);
  for (const r of live) if (r.exitCode === null) r.kill('SIGKILL');
  for (const e of envs.splice(0)) {
    spawnSync(process.execPath, [CLI, 'shutdown'], { env: e.env, timeout: 15000 });
    rmDir(e.home);
  }
  sweepFixtureProcesses();
});

async function newEnv(extra: Record<string, string> = {}): Promise<Env> {
  const home = tmpDir();
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PORTLESS_HOME: home, PORTLESS_PORT: String(port), PORTLESS_HEALTH_INTERVAL_MS: '200', NO_COLOR: '1', ...extra };
  delete env['PORTLESS_CONFIG'];
  const e = { home, port, env };
  envs.push(e);
  return e;
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(e: Env, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Result {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: e.env, cwd: opts.cwd ?? fixtureDir, encoding: 'utf8', timeout: opts.timeoutMs ?? 20000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

interface Runner {
  child: ChildProcess;
  out: () => string;
  exited: Promise<number | null>;
}

function startRunner(e: Env, args: string[], cwd = fixtureDir): Runner {
  const child = spawn(process.execPath, [CLI, ...args], { env: e.env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  child.stdout!.on('data', (d) => (buf += d));
  child.stderr!.on('data', (d) => (buf += d));
  runners.push(child);
  return { child, out: () => buf, exited: new Promise((r) => child.on('exit', (c) => r(c))) };
}

function list(e: Env): Array<{ name: string; id: string; status: string; port: number }> {
  const r = cli(e, ['list', '--json']);
  return r.code === 0 ? JSON.parse(r.stdout) : [];
}

const get = (e: Env, name: string, p = '/') => request(e.port, `${name}.localhost:${e.port}`, p);

async function fetchOk(port: number): Promise<boolean> {
  try {
    const r = await request(port, 'x', '/');
    return r.status === 200;
  } catch {
    return false;
  }
}

describe('CLI end to end (real daemon and processes)', () => {
  test('start -> run two services -> reach both by hostname -> list/inspect/status -> stop -> shutdown', async () => {
    const e = await newEnv();
    const start = cli(e, ['start']);
    assert.equal(start.code, 0, start.stderr);
    assert.match(start.stdout, new RegExp(`Proxy:\\s+http://127\\.0\\.0\\.1:${e.port}`));

    const fe = startRunner(e, ['run', 'frontend', '--', process.execPath, serverJs, 'FE', '--flag={port}']);
    const api = startRunner(e, ['run', 'api', '--', process.execPath, serverJs, 'API']);
    await waitFor(() => list(e).filter((s) => s.status === 'running').length === 2, 10000, 'both services running');

    const a = await get(e, 'frontend');
    const b = await get(e, 'api');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const [label, port, host, name, url, extra] = a.text.split('|');
    assert.equal(label, 'FE');
    assert.equal(host, '127.0.0.1');
    assert.equal(name, 'frontend');
    assert.equal(url, `http://frontend.localhost:${e.port}`);
    assert.equal(extra, `--flag=${port}`, '{port} placeholder is substituted');
    assert.equal(b.text.split('|')[0], 'API');
    assert.notEqual(port, b.text.split('|')[1], 'services get different ports');

    assert.match(fe.out(), /Service:\s+frontend/);
    assert.match(fe.out(), new RegExp(`URL:\\s+http://frontend\\.localhost:${e.port}`));
    assert.match(fe.out(), /Status:\s+Starting/);

    const ls = cli(e, ['list']);
    assert.match(ls.stdout, /NAME\s+URL\s+TARGET\s+STATUS\s+UPTIME/);
    assert.match(ls.stdout, /api\s+http:\/\/api\.localhost/);
    const ins = cli(e, ['inspect', 'api']);
    assert.match(ins.stdout, /Source\s+run/);
    assert.match(ins.stdout, new RegExp(`Runner PID\\s+${api.child.pid}`));
    const st = cli(e, ['status']);
    assert.match(st.stdout, /2 \(2 running\)/);
    assert.equal(JSON.parse(cli(e, ['status', '--json']).stdout).running, true);

    // stop one service: its runner exits cleanly and the other keeps working
    const stop = cli(e, ['stop', 'frontend']);
    assert.equal(stop.code, 0, stop.stderr);
    assert.match(stop.stdout, /Stopped frontend/);
    assert.equal(await fe.exited, 0, 'runner exits with the child exit code (clean SIGTERM exit)');
    assert.equal((await get(e, 'frontend')).status, 404);
    assert.equal((await get(e, 'api')).status, 200);
    assert.deepEqual(list(e).map((s) => s.name), ['api']);

    const all = cli(e, ['stop', '--all']);
    assert.equal(all.code, 0, all.stderr);
    await api.exited;
    assert.deepEqual(list(e), []);

    const down = cli(e, ['shutdown']);
    assert.match(down.stdout, /stopped/);
    assert.equal(cli(e, ['status']).code, 1);
    assert.equal(fs.existsSync(path.join(e.home, 'portless.sock')), false);
  });

  test('`run` starts the daemon automatically when it is not running', async () => {
    const e = await newEnv();
    const r = startRunner(e, ['run', 'auto', '--', process.execPath, serverJs, 'AUTO']);
    await waitFor(() => list(e).some((s) => s.name === 'auto' && s.status === 'running'), 12000, 'auto-started service');
    assert.match(r.out(), /daemon is not running; starting it/);
    assert.equal((await get(e, 'auto')).text.split('|')[0], 'AUTO');
  });

  test('an explicit --port is honoured', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const p = await freePort();
    startRunner(e, ['run', 'fixed', '--port', String(p), '--', process.execPath, serverJs, 'FIXED']);
    await waitFor(() => list(e).some((s) => s.name === 'fixed' && s.status === 'running'), 10000);
    assert.equal(list(e)[0]!.port, p);
    assert.equal((await get(e, 'fixed')).text.split('|')[1], String(p));
  });

  test('a duplicate name is refused with a clear message; --force replaces it', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    startRunner(e, ['run', 'dup', '--', process.execPath, serverJs, 'ONE']);
    await waitFor(() => list(e).some((s) => s.name === 'dup' && s.status === 'running'), 10000);
    const second = cli(e, ['run', 'dup', '--', process.execPath, serverJs, 'TWO']);
    assert.equal(second.code, 1);
    assert.match(second.stderr, /name 'dup' is already used by service svc_[a-f0-9]+ \(running.*--force/);
    assert.equal((await get(e, 'dup')).text.split('|')[0], 'ONE', 'original is untouched');

    startRunner(e, ['run', 'dup', '--force', '--', process.execPath, serverJs, 'THREE']);
    await waitFor(async () => (await get(e, 'dup')).text.startsWith('THREE'), 10000, 'replacement to take over');
  });

  test('`register` adds an already-running service; `stop` removes it', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const p = await freePort();
    const srv = spawn(process.execPath, [serverJs, 'EXT'], { env: { ...process.env, PORT: String(p) }, stdio: 'ignore' });
    runners.push(srv);
    await waitFor(async () => (await fetchOk(p)) === true, 5000, 'external service');
    const r = cli(e, ['register', 'external', `127.0.0.1:${p}`]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /URL:\s+http:\/\/external\.localhost/);
    await waitFor(() => list(e).some((s) => s.name === 'external' && s.status === 'running'), 5000);
    assert.equal((await get(e, 'external')).text.split('|')[0], 'EXT');
    assert.match(cli(e, ['register', 'bad', '10.0.0.1:80']).stderr, /not a loopback address/);
    assert.match(cli(e, ['register', 'Bad', '3000']).stderr, /must be lowercase/);
    assert.equal(cli(e, ['stop', 'external']).code, 0);
    assert.deepEqual(list(e), []);
    srv.kill('SIGKILL');
  });

  test('a command that does not exist fails cleanly and leaves nothing registered', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const r = cli(e, ['run', 'nope', '--', 'definitely-not-a-real-command-xyz']);
    assert.equal(r.code, 127);
    assert.match(r.stderr, /command not found/);
    assert.deepEqual(list(e), []);
  });

  test('the exit code of the supervised command is propagated', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const r = cli(e, ['run', 'exits', '--', process.execPath, '-e', 'process.exit(7)']);
    assert.equal(r.code, 7);
    assert.deepEqual(list(e), []);
  });

  test('usage errors exit 2 with a useful message', async () => {
    const e = await newEnv();
    for (const [args, re] of [
      [['bogus'], /unknown command 'bogus'/],
      [['run', 'x'], /missing command/],
      [['run', '--', 'node'], /usage: portless run/],
      [['stop'], /usage: portless stop/],
      [['stop', 'a', '--all'], /usage: portless stop/],
      [['list', '--nope'], /Unknown option/],
      [['start', '--port', 'abc'], /--port must be an integer/],
      [['inspect'], /usage: portless inspect/],
    ] as Array<[string[], RegExp]>) {
      const r = cli(e, args);
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, re, args.join(' '));
    }
    assert.equal(cli(e, ['help']).code, 0);
    assert.match(cli(e, ['version']).stdout, /^\d+\.\d+\.\d+/);
  });

  test('commands that need the daemon say so when it is not running', async () => {
    const e = await newEnv();
    for (const args of [['list'], ['inspect', 'x'], ['stop', 'x']]) {
      const r = cli(e, args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, /daemon is not running/);
      assert.match(r.stderr, /portless start/);
    }
    assert.equal(cli(e, ['shutdown']).code, 0);
  });

  test('stopping an unknown service is an error', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const r = cli(e, ['stop', 'ghost']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no service named or identified 'ghost'/);
  });

  test('start twice is idempotent; start with a busy port or invalid config fails clearly', async () => {
    const e = await newEnv();
    assert.equal(cli(e, ['start']).code, 0);
    assert.match(cli(e, ['start']).stdout, /already running/);

    const e2 = await newEnv({ PORTLESS_PORT: String(e.port) });
    const busy = cli(e2, ['start']);
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, /already in use/);

    const e3 = await newEnv({ PORTLESS_PORT: '99999' });
    const bad = cli(e3, ['start']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /invalid configuration[\s\S]*PORTLESS_PORT/);

    const e4 = await newEnv({ PORTLESS_HOST: '0.0.0.0' });
    assert.match(cli(e4, ['start']).stderr, /allow_remote/);
  });

  test('portless.toml in the working directory configures the daemon and static services', async () => {
    const e = await newEnv();
    delete e.env['PORTLESS_PORT'];
    const proj = tmpDir('plp-');
    try {
      const p = await freePort();
      const sp = await freePort();
      const staticSrv = spawn(process.execPath, [serverJs, 'STATIC'], { env: { ...process.env, PORT: String(sp) }, stdio: 'ignore' });
      runners.push(staticSrv);
      fs.writeFileSync(path.join(proj, 'portless.toml'), `[server]\nport = ${p}\n\n[services.docs]\ntarget = "127.0.0.1:${sp}"\n`);
      e.port = p;
      await waitFor(async () => (await fetchOk(sp)) === true, 5000, 'static upstream');
      const r = cli(e, ['start'], { cwd: proj });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /portless\.toml/);
      await waitFor(() => list(e).some((s) => s.name === 'docs' && s.status === 'running'), 5000);
      assert.equal((await get(e, 'docs')).text.split('|')[0], 'STATIC');
    } finally {
      rmDir(proj);
    }
  });

  test('doctor reports a healthy installation and flags problems', async () => {
    const e = await newEnv();
    const before = cli(e, ['doctor']);
    assert.match(before.stdout, /\[ok\s*\] Node\.js/);
    assert.match(before.stdout, /\[warn\] Daemon: not running/);
    assert.match(before.stdout, /Proxy port: .* is available/);
    cli(e, ['start']);
    const after = cli(e, ['doctor']);
    assert.match(after.stdout, /\[ok\s*\] Daemon: running/);
    assert.equal(after.code, 0);
    const hosts = cli(e, ['doctor', '--print-hosts']);
    assert.match(hosts.stdout, /never modifies this file/);
    const e2 = await newEnv({ PORTLESS_PORT: String(e.port) });
    assert.match(cli(e2, ['doctor']).stdout, /\[FAIL\] Proxy port/);
    assert.equal(cli(e2, ['doctor']).code, 1);
  });
});

describe('crash recovery (real processes, SIGKILL)', () => {
  for (const keepState of [true, false]) {
    test(`daemon killed with SIGKILL: restart cleans the stale socket and the runner's service comes back (state file ${keepState ? 'kept' : 'deleted -> runner re-registers'})`, async () => {
      const e = await newEnv();
      cli(e, ['start']);
      startRunner(e, ['run', 'survivor', '--', process.execPath, serverJs, 'SURV']);
      await waitFor(() => list(e).some((s) => s.name === 'survivor' && s.status === 'running'), 10000);
      const idBefore = list(e)[0]!.id;
      await sleep(300); // let the debounced state write land
      const pid = JSON.parse(cli(e, ['status', '--json']).stdout).pid as number;

      process.kill(pid, 'SIGKILL');
      await waitFor(() => cli(e, ['status']).code === 1, 5000, 'daemon to be gone');
      if (process.platform !== 'win32') assert.ok(fs.existsSync(path.join(e.home, 'portless.sock')), 'SIGKILL leaves the socket file behind');
      if (!keepState) fs.rmSync(path.join(e.home, 'state.json'), { force: true });
      assert.match(cli(e, ['doctor']).stdout, /stale control socket|not running/);

      const restart = cli(e, ['start']);
      assert.equal(restart.code, 0, restart.stderr);
      await waitFor(() => list(e).some((s) => s.name === 'survivor' && s.status === 'running'), 12000, 'service to be restored');
      assert.equal(list(e)[0]!.id, idBefore, 'same service identity');
      assert.equal((await get(e, 'survivor')).text.split('|')[0], 'SURV');
    });
  }

  test('runner killed with SIGKILL: its registration goes stale and is removed automatically', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const r = startRunner(e, ['run', 'orphaned', '--', process.execPath, serverJs, 'ORPH']);
    await waitFor(() => list(e).some((s) => s.name === 'orphaned' && s.status === 'running'), 10000);
    r.child.kill('SIGKILL');
    await r.exited;
    // The child is orphaned (documented limitation) and keeps serving, but the registration must not outlive its supervisor.
    await waitFor(() => !list(e).some((s) => s.name === 'orphaned'), 20000, 'stale registration to expire');
    assert.equal((await get(e, 'orphaned')).status, 404);
  });

  test('a command that ignores SIGTERM is force-killed about 5 seconds after `portless stop`', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const stubborn = path.join(fixtureDir, 'stubborn.cjs');
    fs.writeFileSync(stubborn, `const h=require('http');process.on('SIGTERM',()=>{});h.createServer((q,s)=>s.end('x')).listen(Number(process.env.PORT),'127.0.0.1');`);
    const r = startRunner(e, ['run', 'stubborn', '--', process.execPath, stubborn]);
    await waitFor(() => list(e).some((s) => s.name === 'stubborn' && s.status === 'running'), 10000);
    const t0 = Date.now();
    const stop = cli(e, ['stop', 'stubborn']);
    const took = Date.now() - t0;
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(await r.exited, 137, 'runner reports 128+SIGKILL');
    assert.ok(took >= 4000 && took < 9500, `forced kill should land after ~5s, took ${took}ms`);
    assert.deepEqual(list(e), []);
  });

  test('SIGTERM to a runner stops its child and deregisters promptly', async () => {
    const e = await newEnv();
    cli(e, ['start']);
    const r = startRunner(e, ['run', 'termme', '--', process.execPath, serverJs, 'TERM']);
    await waitFor(() => list(e).some((s) => s.name === 'termme' && s.status === 'running'), 10000);
    r.child.kill('SIGTERM');
    assert.equal(await r.exited, 0);
    assert.deepEqual(list(e), []);
  });
});
