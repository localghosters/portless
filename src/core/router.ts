import { parseHostHeader, isValidServiceName } from './validate.js';

export type RouteStatus = 'starting' | 'running' | 'unreachable' | 'stopping';

export interface RouteTarget {
  name: string;
  host: string;
  port: number;
  status: RouteStatus;
}

/** What the proxy needs from a registry. Keeps the networking engine decoupled from registry internals. */
export interface RouteTable {
  lookup(name: string): RouteTarget | undefined;
  names(): string[];
}

export type Route =
  | { kind: 'service'; name: string; target: RouteTarget; hostPort?: number }
  | { kind: 'index'; hostPort?: number }
  | { kind: 'unknown-service'; name: string; hostPort?: number }
  | { kind: 'forbidden-host'; host: string }
  | { kind: 'bad-host' };

/**
 * Maps a Host header to a routing decision.
 *
 * Only `<name>.<domain>` (and bare `<domain>`) are served. Any other Host is
 * refused, which is what stops DNS-rebinding: a page on evil.example whose
 * DNS answer points at 127.0.0.1 still sends `Host: evil.example`.
 */
export function routeHost(hostHeader: string | undefined, table: RouteTable, domain = 'localhost'): Route {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return { kind: 'bad-host' };
  const { hostname, port: hostPort } = parsed;
  if (hostname === domain) return { kind: 'index', hostPort };
  const suffix = '.' + domain;
  if (!hostname.endsWith(suffix)) return { kind: 'forbidden-host', host: hostname };
  const label = hostname.slice(0, -suffix.length);
  if (!isValidServiceName(label)) return { kind: 'unknown-service', name: label, hostPort };
  const target = table.lookup(label);
  if (!target) return { kind: 'unknown-service', name: label, hostPort };
  return { kind: 'service', name: label, target, hostPort };
}
