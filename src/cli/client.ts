import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PortlessError } from '../core/errors.js';
import { ipcCall } from '../ipc/client.js';
import { endpointAddress } from '../ipc/endpoint.js';
import { ensureSecureDir, homePaths, readToken, resolveHome } from '../daemon/paths.js';
import type { HomePaths } from '../daemon/paths.js';
import { findConfigFile } from '../config/config.js';

export interface Daemonish {
  home: string;
  paths: HomePaths;
  address: string;
  call<T = any>(method: string, params?: unknown): Promise<T>;
  ping(): Promise<boolean>;
}

/** Resolves where the daemon lives and returns a thin IPC handle. Does not require the daemon to be running. */
export function connect(env: NodeJS.ProcessEnv = process.env): Daemonish {
  const home = resolveHome(env);
  const paths = homePaths(home);
  const address = endpointAddress(home);
  const token = (): string => {
    try {
      return readToken(paths.token);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new PortlessError('DAEMON_NOT_RUNNING', 'the Portless daemon is not running (start it with: portless start)');
      }
      throw e;
    }
  };
  return {
    home,
    paths,
    address,
    call: (method, params) => ipcCall({ address, token: token() }, method, params),
    ping: () =>
      ipcCall({ address, timeoutMs: 1000 }, 'ping').then(
        () => true,
        () => false,
      ),
  };
}

export interface StartOptions {
  port?: number;
  host?: string;
  config?: string;
  timeoutMs?: number;
}

/** Spawns the daemon as a detached background process and waits until its control interface answers. */
export async function startDaemonDetached(d: Daemonish, opts: StartOptions = {}): Promise<void> {
  ensureSecureDir(d.home);
  try {
    if (fs.statSync(d.paths.log).size > 1024 * 1024) fs.renameSync(d.paths.log, d.paths.log + '.1');
  } catch {
    /* no log yet */
  }
  const cfg = opts.config ? path.resolve(opts.config) : findConfigFile(process.cwd());
  const args = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'daemon', 'main.js'),
    ...(cfg ? ['--config', cfg] : []),
    ...(opts.host !== undefined ? ['--host', opts.host] : []),
    ...(opts.port !== undefined ? ['--port', String(opts.port)] : []),
  ];
  const fd = fs.openSync(d.paths.log, 'a', 0o600);
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: process.env });
  fs.closeSync(fd);
  let exitCode: number | null | undefined;
  child.on('exit', (code) => (exitCode = code));
  child.on('error', () => {
    exitCode = -1;
  });
  child.unref();

  const deadline = Date.now() + (opts.timeoutMs ?? 8000);
  while (Date.now() < deadline) {
    if (await d.ping()) return;
    if (exitCode !== undefined) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 100));
  const detail = tailLog(d.paths.log, 8);
  if (exitCode === 75) throw new PortlessError('DAEMON_ALREADY_RUNNING', `daemon could not start: ${lastError(detail) || 'port or control socket already in use'}`);
  throw new PortlessError(
    'INTERNAL',
    `daemon failed to start${exitCode !== undefined ? ` (exit code ${exitCode})` : ' within the timeout'}.\n` +
      (detail ? `Last log lines (${d.paths.log}):\n${detail}` : `See ${d.paths.log}`),
  );
}

export function tailLog(file: string, lines: number): string {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).map((l) => '  ' + l).join('\n');
  } catch {
    return '';
  }
}

function lastError(tail: string): string {
  const l = tail.split('\n').reverse().find((x) => / ERROR /.test(x));
  return l ? l.replace(/^\s*\S+\s+ERROR\s+/, '') : '';
}

/** Starts the daemon first if it is not running. */
export async function ensureDaemon(d: Daemonish, note: (s: string) => void): Promise<void> {
  if (await d.ping()) return;
  note('Portless daemon is not running; starting it...');
  await startDaemonDetached(d);
}
