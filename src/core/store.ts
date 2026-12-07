import fs from 'node:fs';
import path from 'node:path';
import type { ServiceRecord } from './registry.js';

export interface StateFile {
  version: 1;
  savedAt: number;
  services: ServiceRecord[];
}

export interface LoadResult {
  services: unknown[];
  warning?: string;
}

/**
 * Atomic JSON state file. Writes go to a temp file (mode 0600) that is then
 * renamed over the target, so a crash mid-write leaves either the old or the
 * new file intact, never a torn one.
 */
export class StateStore {
  private timer: NodeJS.Timeout | undefined;
  private pending: (() => ServiceRecord[]) | undefined;

  constructor(
    private readonly file: string,
    private readonly debounceMs = 50,
  ) {}

  load(): LoadResult {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { services: [] };
      return { services: [], warning: `cannot read state file ${this.file}: ${(e as Error).message}` };
    }
    try {
      const parsed = JSON.parse(text) as Partial<StateFile>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.services)) throw new Error('unrecognised state file format');
      return { services: parsed.services };
    } catch (e) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, backup);
      } catch {
        /* best effort */
      }
      return { services: [], warning: `state file was unreadable (${(e as Error).message}); moved to ${backup}` };
    }
  }

  /** Schedules a debounced write of whatever `snapshot()` returns at write time. */
  schedule(snapshot: () => ServiceRecord[]): void {
    this.pending = snapshot;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.debounceMs);
    this.timer.unref();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const snap = this.pending;
    this.pending = undefined;
    if (snap) this.writeNow(snap());
  }

  private writeNow(services: ServiceRecord[]): void {
    const persisted = services.filter((s) => s.source !== 'config');
    const data: StateFile = { version: 1, savedAt: Date.now(), services: persisted };
    const tmp = path.join(path.dirname(this.file), `.state.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
