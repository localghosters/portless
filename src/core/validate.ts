import net from 'node:net';
import { PortlessError } from './errors.js';

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Service names become DNS labels (`<name>.localhost`), so they follow
 * RFC 1123 label rules, restricted to lowercase. Names are never silently
 * normalised: "Frontend" is rejected rather than rewritten.
 */
export function validateServiceName(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new PortlessError('INVALID_NAME', 'service name must be a non-empty string');
  }
  if (input.length > 63) {
    throw new PortlessError('INVALID_NAME', `service name '${truncate(input)}' is longer than 63 characters`);
  }
  if (input !== input.toLowerCase()) {
    throw new PortlessError(
      'INVALID_NAME',
      `service name '${truncate(input)}' must be lowercase (try '${truncate(input.toLowerCase())}')`,
    );
  }
  if (!NAME_RE.test(input)) {
    throw new PortlessError(
      'INVALID_NAME',
      `service name '${truncate(input)}' is not a valid hostname label: use a-z, 0-9 and '-', ` +
        `starting and ending with a letter or digit`,
    );
  }
  // Labels with "--" in positions 3-4 are reserved for IDNA ("xn--"); refuse them
  // so a name can never be a punycode-encoded lookalike.
  if (input.slice(2, 4) === '--') {
    throw new PortlessError('INVALID_NAME', `service name '${input}' must not contain '--' in the 3rd and 4th position`);
  }
  return input;
}

export function isValidServiceName(input: unknown): input is string {
  try {
    validateServiceName(input);
    return true;
  } catch {
    return false;
  }
}

/** Loopback only: `localhost`, 127.0.0.0/8 and ::1. 0.0.0.0 and :: are deliberately excluded. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  return net.isIPv4(h) && h.startsWith('127.');
}

export interface Target {
  host: string;
  port: number;
}

/**
 * Parses `5173`, `:5173`, `host:5173`, `[::1]:5173` or `http://host:5173`.
 * Only loopback hosts are accepted so the proxy can never be pointed at an
 * arbitrary internal or external destination (SSRF protection).
 */
export function parseTarget(input: unknown): Target {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new PortlessError('INVALID_TARGET', 'target must be a non-empty string such as 127.0.0.1:5173');
  }
  let s = input.trim();
  if (/^http:\/\//i.test(s)) s = s.slice(7);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    throw new PortlessError('INVALID_TARGET', `target '${truncate(input)}': only plain http targets are supported`);
  }
  if (s.endsWith('/')) s = s.slice(0, -1);
  if (/[\s/?#@\\]/.test(s)) {
    throw new PortlessError('INVALID_TARGET', `target '${truncate(input)}' must be host:port without path, credentials or whitespace`);
  }
  let host: string;
  let portStr: string;
  if (/^\d+$/.test(s)) {
    host = '127.0.0.1';
    portStr = s;
  } else if (s.startsWith(':')) {
    host = '127.0.0.1';
    portStr = s.slice(1);
  } else if (s.startsWith('[')) {
    const end = s.indexOf(']');
    const rest = end < 0 ? '' : s.slice(end + 1);
    if (end < 0 || !rest.startsWith(':')) {
      throw new PortlessError('INVALID_TARGET', `target '${truncate(input)}' is not a valid [ipv6]:port`);
    }
    host = s.slice(1, end);
    portStr = rest.slice(1);
  } else {
    const i = s.lastIndexOf(':');
    if (i < 0 || s.indexOf(':') !== i) {
      throw new PortlessError('INVALID_TARGET', `target '${truncate(input)}' must look like host:port`);
    }
    host = s.slice(0, i);
    portStr = s.slice(i + 1);
  }
  host = host.toLowerCase();
  const port = validatePort(/^\d{1,5}$/.test(portStr) ? Number(portStr) : NaN, false, 'INVALID_TARGET');
  if (!isLoopbackHost(host)) {
    throw new PortlessError(
      'INVALID_TARGET',
      `target host '${truncate(host)}' is not a loopback address; Portless only routes to ` +
        `localhost, 127.0.0.0/8 and ::1`,
    );
  }
  return { host, port };
}

export function validatePort(
  n: unknown,
  allowZero = false,
  code: 'INVALID_TARGET' | 'INVALID_PARAMS' | 'CONFIG_INVALID' = 'INVALID_PARAMS',
): number {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < (allowZero ? 0 : 1) || n > 65535) {
    throw new PortlessError(code, `port must be an integer between ${allowZero ? 0 : 1} and 65535`);
  }
  return n;
}

export interface ParsedHost {
  hostname: string;
  port?: number;
}

/**
 * Parses a Host header value into a lowercase hostname (no trailing dot) and
 * optional port. Returns null for anything malformed; callers answer 400.
 */
export function parseHostHeader(value: string | undefined): ParsedHost | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    let portPart: string | undefined;
    if (rest !== '') {
      if (!rest.startsWith(':')) return null;
      portPart = rest.slice(1);
    }
    const inner = value.slice(1, end);
    if (!net.isIPv6(inner)) return null;
    return finishHost(inner.toLowerCase(), portPart);
  }
  let hostPart = value;
  let portPart: string | undefined;
  const colon = value.indexOf(':');
  if (colon >= 0) {
    if (value.indexOf(':', colon + 1) >= 0) return null;
    hostPart = value.slice(0, colon);
    portPart = value.slice(colon + 1);
  }
  let h = hostPart.toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (h.length === 0 || !/^[a-z0-9._-]+$/.test(h) || h.includes('..')) return null;
  return finishHost(h, portPart);
}

function finishHost(hostname: string, portPart: string | undefined): ParsedHost | null {
  if (portPart === undefined) return { hostname };
  if (!/^\d{1,5}$/.test(portPart)) return null;
  const port = Number(portPart);
  if (port > 65535) return null;
  return { hostname, port };
}

/** Make untrusted text safe to embed in messages: printable ASCII only, bounded length. */
export function truncate(s: string, n = 64): string {
  const clean = s.replace(/[^\x20-\x7e]/g, '?');
  return clean.length > n ? clean.slice(0, n) + '...' : clean;
}
