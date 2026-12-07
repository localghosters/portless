import net from 'node:net';
import type { ServiceRegistry } from '../core/registry.js';
import type { ProxyLogger } from '../core/proxy.js';

/** TCP connect probe. Resolves true if something accepts a connection within the timeout. */
export function probePort(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export interface HealthOptions {
  registry: ServiceRegistry;
  intervalMs: number;
  probeTimeoutMs?: number;
  /** How long a service may stay in "starting" before being reported "unreachable". */
  startupGraceMs?: number;
  now?: () => number;
  logger?: ProxyLogger;
}

/**
 * Periodically (1) sweeps registrations whose heartbeat lapsed and
 * (2) probes each remaining target to keep its status honest.
 * It is the only writer of running/unreachable status.
 */
export class HealthMonitor {
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private readonly now: () => number;

  constructor(private readonly o: HealthOptions) {
    this.now = o.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.o.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One sweep + probe cycle. Overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const expired = this.o.registry.expireStale();
      for (const s of expired) this.o.logger?.warn(`service '${s.name}' (${s.id}) expired: no heartbeat for more than ${s.ttlMs}ms`);
      const grace = this.o.startupGraceMs ?? 30_000;
      await Promise.all(
        this.o.registry.list().map(async (svc) => {
          if (svc.status === 'stopping') return;
          const up = await probePort(svc.host, svc.port, this.o.probeTimeoutMs ?? 500);
          if (up) this.o.registry.setStatus(svc.id, 'running');
          else if (svc.status === 'running') this.o.registry.setStatus(svc.id, 'unreachable');
          else if (svc.status === 'starting' && this.now() - svc.registeredAt > grace) this.o.registry.setStatus(svc.id, 'unreachable');
        }),
      );
    } catch (e) {
      this.o.logger?.error(`health check failed: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }
}
