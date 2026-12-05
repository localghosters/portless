import fs from 'node:fs';
import path from 'node:path';
/**
 * Atomic JSON state file. Writes go to a temp file (mode 0600) that is then
 * renamed over the target, so a crash mid-write leaves either the old or the
 * new file intact, never a torn one.
 */
export class StateStore {
    file;
    debounceMs;
    timer;
    pending;
    constructor(file, debounceMs = 50) {
        this.file = file;
        this.debounceMs = debounceMs;
    }
    load() {
        let text;
        try {
            text = fs.readFileSync(this.file, 'utf8');
        }
        catch (e) {
            if (e.code === 'ENOENT')
                return { services: [] };
            return { services: [], warning: `cannot read state file ${this.file}: ${e.message}` };
        }
        try {
            const parsed = JSON.parse(text);
            if (parsed?.version !== 1 || !Array.isArray(parsed.services))
                throw new Error('unrecognised state file format');
            return { services: parsed.services };
        }
        catch (e) {
            const backup = `${this.file}.corrupt-${Date.now()}`;
            try {
                fs.renameSync(this.file, backup);
            }
            catch {
                /* best effort */
            }
            return { services: [], warning: `state file was unreadable (${e.message}); moved to ${backup}` };
        }
    }
    /** Schedules a debounced write of whatever `snapshot()` returns at write time. */
    schedule(snapshot) {
        this.pending = snapshot;
        if (this.timer)
            return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.flush();
        }, this.debounceMs);
        this.timer.unref();
    }
    flush() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        const snap = this.pending;
        this.pending = undefined;
        if (snap)
            this.writeNow(snap());
    }
    writeNow(services) {
        const persisted = services.filter((s) => s.source !== 'config');
        const data = { version: 1, savedAt: Date.now(), services: persisted };
        const tmp = path.join(path.dirname(this.file), `.state.${process.pid}.${Date.now()}.tmp`);
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }
}
//# sourceMappingURL=store.js.map