import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
function read() {
    try {
        // dist/src/version.js -> ../../package.json (also correct for src/ when run via a TS loader)
        const dir = path.dirname(fileURLToPath(import.meta.url));
        for (const rel of ['../../package.json', '../package.json']) {
            const p = path.join(dir, rel);
            if (fs.existsSync(p)) {
                const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (pkg.name === '@localghosters/portless' && pkg.version)
                    return pkg.version;
            }
        }
    }
    catch {
        /* fall through */
    }
    return 'unknown';
}
export const VERSION = read();
//# sourceMappingURL=version.js.map