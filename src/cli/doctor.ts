import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import { loadConfig } from '../config/config.js';
import { isLoopbackHost } from '../core/validate.js';
import { assertSocketPathOk, probeEndpoint } from '../ipc/endpoint.js';
import type { Daemonish } from './client.js';

export type Level = 'ok' | 'warn' | 'fail';
export interface Check {
  name: string;
  level: Level;
  message: string;
  hint?: string;
}

export async function runDoctor(d: Daemonish): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, level: Level, message: string, hint?: string) => checks.push({ name, level, message, ...(hint ? { hint } : {}) });

  // Runtime
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) add('Node.js', 'ok', `v${process.versions.node}`);
  else add('Node.js', 'fail', `v${process.versions.node} is older than the required v22`, 'Install Node.js 22 or newer.');

  if (process.platform !== 'linux') {
    add('Platform', 'warn', `${process.platform}: Portless has only been tested on Linux so far`, 'Please report problems at https://github.com/LocalGhosters/portless/issues');
  } else add('Platform', 'ok', 'linux (tested)');

  // Configuration
  let cfg: ReturnType<typeof loadConfig> | undefined;
  try {
    cfg = loadConfig();
    add('Configuration', 'ok', cfg.sources.file ? `loaded ${cfg.sources.file}` : 'no portless.toml found; using defaults');
  } catch (e) {
    add('Configuration', 'fail', (e as Error).message, 'Fix the reported lines in portless.toml or unset the offending PORTLESS_* variable.');
  }

  // Home directory and secrets
  try {
    const st = fs.lstatSync(d.home);
    if (st.isSymbolicLink() || !st.isDirectory()) add('Home directory', 'fail', `${d.home} is not a plain directory`, 'Remove it or set PORTLESS_HOME elsewhere.');
    else if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) add('Home directory', 'warn', `${d.home} is accessible by other users (mode ${(st.mode & 0o777).toString(8)})`, `Run: chmod 700 ${d.home}`);
    else add('Home directory', 'ok', d.home);
  } catch {
    add('Home directory', 'ok', `${d.home} (will be created on first start)`);
  }
  try {
    assertSocketPathOk(d.address);
    add('Control socket path', 'ok', d.address);
  } catch (e) {
    add('Control socket path', 'fail', (e as Error).message);
  }

  // Daemon
  const state = await probeEndpoint(d.address);
  let running = false;
  if (state === 'live') {
    running = true;
    try {
      const st = await d.call<{ pid: number; version: string; proxy: { host: string; port: number } }>('status');
      add('Daemon', 'ok', `running (pid ${st.pid}, v${st.version}), proxy on ${st.proxy.host}:${st.proxy.port}`);
    } catch (e) {
      add('Daemon', 'fail', `a daemon answers on the control socket but rejected us: ${(e as Error).message}`, 'The token file may be stale. Stop the daemon and delete it, then start again.');
    }
  } else if (state === 'stale') {
    add('Daemon', 'warn', 'stale control socket from a crashed daemon (will be removed on start)', 'Run: portless start');
  } else add('Daemon', 'warn', 'not running', 'Run: portless start');

  // Proxy port
  if (cfg && !running && cfg.server.port !== 0) {
    const free = await canBind(cfg.server.host, cfg.server.port);
    if (free === true) add('Proxy port', 'ok', `${cfg.server.host}:${cfg.server.port} is available`);
    else add('Proxy port', 'fail', `${cfg.server.host}:${cfg.server.port} cannot be bound (${free})`, 'Choose another port: portless start --port <n> or set [server] port in portless.toml.');
    if (cfg.server.port < 1024 && process.platform !== 'win32' && process.getuid?.() !== 0) {
      add('Privileged port', 'warn', `port ${cfg.server.port} is below 1024 and usually needs elevated privileges`, 'Use a port >= 1024 (the default is 1355).');
    }
  }
  if (cfg && !isLoopbackHost(cfg.server.host)) {
    add('Exposure', 'warn', `proxy is configured to listen on ${cfg.server.host}: registered services are reachable from the network`, 'Use 127.0.0.1 unless you really need remote access.');
  }

  // *.localhost resolution
  const res = await new Promise<string | Error>((resolve) => dns.lookup('portless-doctor.localhost', { all: true }, (e, addrs) => resolve(e ?? addrs.map((a) => a.address).join(', '))));
  if (typeof res === 'string' && res.split(', ').every((a) => isLoopbackHost(a))) {
    add('*.localhost resolution', 'ok', `system resolver maps it to ${res}`);
  } else {
    add(
      '*.localhost resolution',
      'warn',
      'the system resolver does not resolve *.localhost',
      'Chrome, Edge, Firefox and curl >= 7.78 resolve *.localhost to loopback themselves and work anyway. ' +
        'Tools that use the OS resolver (e.g. some CLIs, Python requests, Node http) may fail. ' +
        'Run `portless doctor --print-hosts` for hosts-file lines you can add yourself; Portless never edits that file.',
    );
  }

  // Services
  if (running) {
    try {
      const { services } = await d.call<{ services: Array<{ name: string; status: string; host: string; port: number }> }>('list');
      const bad = services.filter((s) => s.status === 'unreachable');
      if (bad.length) add('Services', 'warn', `${bad.length} unreachable: ${bad.map((s) => `${s.name} (${s.host}:${s.port})`).join(', ')}`, 'Check that those processes are running and listening on the registered port.');
      else add('Services', 'ok', `${services.length} registered, none unreachable`);
    } catch {
      /* covered by the Daemon check */
    }
  }
  return checks;
}

function canBind(host: string, port: number): Promise<true | string> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}
