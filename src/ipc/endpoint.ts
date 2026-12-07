import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PortlessError } from '../core/errors.js';

/**
 * The control channel address is the only platform-specific part of IPC:
 *   - Linux/macOS: a Unix domain socket inside the (0700) home directory.
 *   - Windows:     a named pipe, \\.\pipe\portless-<user>-<hash of home>.
 * Everything above this module (server, client, protocol) uses `net` streams
 * and is identical on every platform.
 */
export function endpointAddress(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const user = (safeUser() || 'user').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
    const h = crypto.createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\portless-${user}-${h}`;
  }
  return path.join(home, 'portless.sock');
}

function safeUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env['USERNAME'] ?? process.env['USER'] ?? '';
  }
}

/** sun_path is 104 bytes on macOS and 108 on Linux; stay below both. */
const MAX_SOCKET_PATH = 100;

export function assertSocketPathOk(address: string): void {
  if (process.platform === 'win32') return;
  if (Buffer.byteLength(address) > MAX_SOCKET_PATH) {
    throw new PortlessError(
      'UNSAFE_PATH',
      `control socket path is too long for this OS (${Buffer.byteLength(address)} > ${MAX_SOCKET_PATH} bytes): ${address}. ` +
        `Set PORTLESS_HOME to a shorter directory.`,
    );
  }
}

/** Is something currently accepting connections on this address? */
export function probeEndpoint(address: string, timeoutMs = 500): Promise<'live' | 'stale' | 'absent'> {
  return new Promise((resolve) => {
    const s = net.connect({ path: address });
    const done = (v: 'live' | 'stale' | 'absent') => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done('stale'));
    s.once('connect', () => done('live'));
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ENOENT' ? 'absent' : 'stale'));
  });
}

/**
 * Prepares to listen on `address`. Throws DAEMON_ALREADY_RUNNING if a live
 * daemon owns it. A leftover socket file from a crashed daemon (connection
 * refused) is removed. On Windows the OS enforces single ownership of a pipe
 * name, so nothing is needed here.
 */
export async function prepareEndpoint(address: string): Promise<{ removedStale: boolean }> {
  assertSocketPathOk(address);
  if (process.platform === 'win32') return { removedStale: false };
  const state = await probeEndpoint(address);
  if (state === 'live') throw new PortlessError('DAEMON_ALREADY_RUNNING', 'a Portless daemon is already running for this home directory');
  if (state === 'absent') return { removedStale: false };
  const st = fs.lstatSync(address);
  if (!st.isSocket()) {
    throw new PortlessError('UNSAFE_PATH', `${address} exists and is not a socket; refusing to remove it`);
  }
  fs.unlinkSync(address);
  return { removedStale: true };
}

export function cleanupEndpoint(address: string): void {
  if (process.platform === 'win32') return;
  try {
    fs.unlinkSync(address);
  } catch {
    /* already gone */
  }
}
