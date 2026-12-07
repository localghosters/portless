import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { PortlessError } from './errors.js';
import { parseTarget, validateServiceName, isLoopbackHost, validatePort } from './validate.js';
import type { RouteStatus, RouteTable, RouteTarget } from './router.js';

export type ServiceStatus = RouteStatus;
export type ServiceSource = 'config' | 'run' | 'register';

export interface ServiceOwner {
  /** PID of the `portless run` process that supervises the service. */
  runnerPid: number;
  command: string[];
  cwd: string;
}

export interface ServiceRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  status: ServiceStatus;
  /** epoch ms */
  registeredAt: number;
  /** epoch ms; last heartbeat or registration */
  lastSeenAt: number;
  /** null = never expires (static registrations); otherwise ms without heartbeat before removal */
  ttlMs: number | null;
  source: ServiceSource;
  owner?: ServiceOwner;
  stopRequested: boolean;
  metadata: Record<string, string>;
}

export interface RegisterInput {
  id?: string;
  name: string;
  /** Either host+port or a target string. */
  host?: string;
  port?: number;
  target?: string;
  ttlMs?: number | null;
  source: ServiceSource;
  owner?: ServiceOwner;
  metadata?: Record<string, string>;
  /** Replace an existing service with the same name (explicit opt-in). */
  replace?: boolean;
}

export type RemovalReason = 'deregistered' | 'expired' | 'replaced';

export interface RegistryEvents {
  registered: [ServiceRecord];
  removed: [ServiceRecord, RemovalReason];
  status: [ServiceRecord, ServiceStatus];
  changed: [];
}

export const MIN_TTL_MS = 1000;
export const MAX_TTL_MS = 3_600_000;
const ID_RE = /^svc_[a-z0-9]{6,40}$/;

export interface RegistryOptions {
  now?: () => number;
  maxServices?: number;
}

/**
 * In-memory service registry. It owns no I/O and no timers: expiry is driven by
 * calling `expireStale()`, which makes it deterministic to test with an
 * injected clock. Persistence and health checks subscribe from the outside.
 */
export class ServiceRegistry extends EventEmitter<RegistryEvents> implements RouteTable {
  private readonly byId = new Map<string, ServiceRecord>();
  private readonly byName = new Map<string, ServiceRecord>();
  private readonly now: () => number;
  private readonly maxServices: number;

  constructor(opts: RegistryOptions = {}) {
    super();
    this.now = opts.now ?? Date.now;
    this.maxServices = opts.maxServices ?? 256;
  }

  register(input: RegisterInput): ServiceRecord {
    const name = validateServiceName(input.name);
    const { host, port } = resolveTarget(input);
    const ttlMs = normaliseTtl(input.ttlMs);
    const metadata = validateMetadata(input.metadata);

    // Anything already expired must not block a new registration.
    this.expireStale();

    let id = input.id;
    if (id !== undefined) {
      if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw new PortlessError('INVALID_PARAMS', `service id must match ${ID_RE}`);
      }
      if (this.byId.has(id)) {
        throw new PortlessError('DUPLICATE_ID', `service id '${id}' is already registered`);
      }
    } else {
      do id = 'svc_' + randomBytes(5).toString('hex');
      while (this.byId.has(id));
    }

    const existing = this.byName.get(name);
    if (existing) {
      if (!input.replace) {
        throw new PortlessError(
          'NAME_COLLISION',
          `name '${name}' is already used by service ${existing.id} (${existing.status}, ${describeSource(existing)}); ` +
            `stop it first or use --force to replace it`,
          { existingId: existing.id, status: existing.status, source: existing.source },
        );
      }
      this.remove(existing, 'replaced');
    }
    if (this.byId.size >= this.maxServices) {
      throw new PortlessError('LIMIT_EXCEEDED', `registry is full (${this.maxServices} services)`);
    }

    const t = this.now();
    const rec: ServiceRecord = {
      id,
      name,
      host,
      port,
      status: 'starting',
      registeredAt: t,
      lastSeenAt: t,
      ttlMs,
      source: input.source,
      stopRequested: false,
      metadata,
      ...(input.owner ? { owner: cloneOwner(input.owner) } : {}),
    };
    this.byId.set(rec.id, rec);
    this.byName.set(rec.name, rec);
    this.emit('registered', clone(rec));
    this.emit('changed');
    return clone(rec);
  }

  /** Remove by id or name. */
  deregister(ref: string): ServiceRecord {
    const rec = this.mustFind(ref);
    this.remove(rec, 'deregistered');
    return clone(rec);
  }

  find(ref: string): ServiceRecord | undefined {
    const rec = this.rawFind(ref);
    return rec ? clone(rec) : undefined;
  }

  list(): ServiceRecord[] {
    return [...this.byId.values()].sort((a, b) => a.name.localeCompare(b.name)).map(clone);
  }

  get size(): number {
    return this.byId.size;
  }

  /** Records a heartbeat. Throws NOT_FOUND if the service is unknown (e.g. expired or daemon restarted). */
  heartbeat(id: string): { stopRequested: boolean } {
    const rec = this.byId.get(id);
    if (!rec) throw new PortlessError('NOT_FOUND', `no service with id '${id}'`);
    rec.lastSeenAt = this.now();
    return { stopRequested: rec.stopRequested };
  }

  setStatus(id: string, status: ServiceStatus): void {
    const rec = this.byId.get(id);
    if (!rec || rec.status === status) return;
    rec.status = status;
    this.emit('status', clone(rec), status);
  }

  requestStop(ref: string): ServiceRecord {
    const rec = this.mustFind(ref);
    rec.stopRequested = true;
    this.setStatus(rec.id, 'stopping');
    this.emit('changed');
    return clone(rec);
  }

  /** Removes every service whose heartbeat TTL has elapsed. Returns the removed records. */
  expireStale(): ServiceRecord[] {
    const t = this.now();
    const expired: ServiceRecord[] = [];
    for (const rec of this.byId.values()) {
      if (rec.ttlMs !== null && t - rec.lastSeenAt > rec.ttlMs) expired.push(rec);
    }
    for (const rec of expired) this.remove(rec, 'expired');
    return expired.map(clone);
  }

  /**
   * Loads persisted records. Entries failing validation or colliding with an
   * existing name are skipped, never trusted. Restored services get a fresh
   * heartbeat window so live runners have time to resume heartbeating.
   */
  restore(records: unknown[]): { restored: number; skipped: string[] } {
    let restored = 0;
    const skipped: string[] = [];
    for (const raw of records) {
      try {
        const r = raw as Partial<ServiceRecord>;
        if (typeof r !== 'object' || r === null) throw new PortlessError('INVALID_PARAMS', 'entry is not an object');
        if (r.source !== 'run' && r.source !== 'register') throw new PortlessError('INVALID_PARAMS', 'unsupported source');
        const rec = this.register({
          ...(r.id !== undefined ? { id: r.id } : {}),
          name: r.name as string,
          host: r.host as string,
          port: r.port as number,
          ttlMs: r.ttlMs ?? null,
          source: r.source,
          ...(r.owner ? { owner: validateOwner(r.owner) } : {}),
          ...(r.metadata ? { metadata: r.metadata } : {}),
        });
        const live = this.byId.get(rec.id);
        if (live && typeof r.registeredAt === 'number' && Number.isFinite(r.registeredAt)) live.registeredAt = r.registeredAt;
        restored++;
      } catch (e) {
        skipped.push(`${(raw as { name?: unknown })?.name ?? '?'}: ${(e as Error).message}`);
      }
    }
    return { restored, skipped };
  }

  // RouteTable ---------------------------------------------------------------
  lookup(name: string): RouteTarget | undefined {
    const rec = this.byName.get(name);
    if (!rec) return undefined;
    // A service whose heartbeat lapsed is stale even if the sweep hasn't run yet.
    if (rec.ttlMs !== null && this.now() - rec.lastSeenAt > rec.ttlMs) return undefined;
    return { name: rec.name, host: rec.host, port: rec.port, status: rec.status };
  }

  names(): string[] {
    return [...this.byName.keys()].filter((n) => this.lookup(n) !== undefined).sort();
  }

  // internals ----------------------------------------------------------------
  private rawFind(ref: string): ServiceRecord | undefined {
    return ref.startsWith('svc_') ? this.byId.get(ref) : this.byName.get(ref);
  }

  private mustFind(ref: string): ServiceRecord {
    const rec = typeof ref === 'string' ? this.rawFind(ref) : undefined;
    if (!rec) throw new PortlessError('NOT_FOUND', `no service named or identified '${String(ref).slice(0, 64)}'`);
    return rec;
  }

  private remove(rec: ServiceRecord, reason: RemovalReason): void {
    this.byId.delete(rec.id);
    if (this.byName.get(rec.name) === rec) this.byName.delete(rec.name);
    this.emit('removed', clone(rec), reason);
    this.emit('changed');
  }
}

function resolveTarget(input: RegisterInput): { host: string; port: number } {
  if (input.target !== undefined) return parseTarget(input.target);
  if (typeof input.host !== 'string' || !isLoopbackHost(input.host)) {
    throw new PortlessError('INVALID_TARGET', 'target host must be a loopback address (localhost, 127.0.0.0/8 or ::1)');
  }
  const port = validatePort(input.port, false, 'INVALID_TARGET');
  return { host: input.host.toLowerCase(), port };
}

function normaliseTtl(ttl: number | null | undefined): number | null {
  if (ttl === undefined || ttl === null) return null;
  if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < MIN_TTL_MS || ttl > MAX_TTL_MS) {
    throw new PortlessError('INVALID_PARAMS', `ttlMs must be null or an integer between ${MIN_TTL_MS} and ${MAX_TTL_MS}`);
  }
  return ttl;
}

function validateMetadata(m: unknown): Record<string, string> {
  if (m === undefined) return {};
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    throw new PortlessError('INVALID_PARAMS', 'metadata must be an object of string values');
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const entries = Object.entries(m);
  if (entries.length > 16) throw new PortlessError('INVALID_PARAMS', 'metadata may have at most 16 keys');
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) throw new PortlessError('INVALID_PARAMS', `invalid metadata key '${k.slice(0, 32)}'`);
    if (typeof v !== 'string' || v.length > 256) {
      throw new PortlessError('INVALID_PARAMS', `metadata '${k}' must be a string of at most 256 characters`);
    }
    out[k] = v;
  }
  return { ...out };
}

export function validateOwner(o: unknown): ServiceOwner {
  const r = o as Partial<ServiceOwner>;
  if (
    typeof r !== 'object' ||
    r === null ||
    typeof r.runnerPid !== 'number' ||
    !Number.isInteger(r.runnerPid) ||
    r.runnerPid <= 0 ||
    !Array.isArray(r.command) ||
    r.command.length === 0 ||
    r.command.length > 256 ||
    !r.command.every((c) => typeof c === 'string' && c.length <= 4096) ||
    typeof r.cwd !== 'string' ||
    r.cwd.length > 4096
  ) {
    throw new PortlessError('INVALID_PARAMS', 'owner must be {runnerPid, command[], cwd}');
  }
  return { runnerPid: r.runnerPid, command: [...r.command], cwd: r.cwd };
}

function cloneOwner(o: ServiceOwner): ServiceOwner {
  return validateOwner(o);
}

function describeSource(r: ServiceRecord): string {
  if (r.source === 'run' && r.owner) return `run by pid ${r.owner.runnerPid}`;
  return r.source === 'config' ? 'from configuration' : 'registered manually';
}

function clone(r: ServiceRecord): ServiceRecord {
  return structuredClone(r);
}
