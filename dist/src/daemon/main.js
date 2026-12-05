import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/config.js';
import { PortlessError, errorMessage } from '../core/errors.js';
import { Daemon } from './daemon.js';
import { createLogger } from './logger.js';
import { resolveHome } from './paths.js';
export function parseDaemonArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            const v = argv[++i];
            if (v === undefined)
                throw new PortlessError('INVALID_PARAMS', `${a} requires a value`);
            return v;
        };
        if (a === '--config')
            out.config = next();
        else if (a === '--host')
            out.host = next();
        else if (a === '--port') {
            const v = next();
            if (!/^\d+$/.test(v) || Number(v) > 65535)
                throw new PortlessError('INVALID_PARAMS', '--port must be an integer between 0 and 65535');
            out.port = Number(v);
        }
        else
            throw new PortlessError('INVALID_PARAMS', `unknown daemon option '${a}'`);
    }
    return out;
}
/**
 * Runs the daemon in the current process until it is asked to stop.
 * Resolves with the process exit code. Used by the detached background
 * process and by `portless start --foreground`.
 */
export async function runDaemon(argv, opts = {}) {
    const stream = opts.stream ?? process.stderr;
    const level = process.env['PORTLESS_LOG_LEVEL'] ?? 'info';
    const logger = createLogger((l) => void stream.write(l), level);
    let daemon;
    try {
        const args = parseDaemonArgs(argv);
        const config = loadConfig({
            ...(args.config ? { file: args.config } : {}),
            overrides: { ...(args.host !== undefined ? { host: args.host } : {}), ...(args.port !== undefined ? { port: args.port } : {}) },
        });
        const home = resolveHome();
        daemon = new Daemon({ home, config, logger });
        await daemon.start();
        logger.info(`portless daemon ready (pid ${process.pid}, home ${home})`);
    }
    catch (e) {
        logger.error(errorMessage(e));
        if (e instanceof PortlessError && e.code === 'CONFIG_INVALID')
            return 78;
        return e instanceof PortlessError && e.code === 'DAEMON_ALREADY_RUNNING' ? 75 : 1;
    }
    const d = daemon;
    return new Promise((resolve) => {
        let closing = false;
        const shutdown = (why, code = 0) => {
            if (closing)
                return;
            closing = true;
            logger.info(`stopping: ${why}`);
            const force = setTimeout(() => resolve(1), 8000);
            force.unref();
            d.stop().then(() => resolve(code), (e) => {
                logger.error(`error while stopping: ${errorMessage(e)}`);
                resolve(1);
            });
        };
        d.on('shutdown-requested', () => shutdown('shutdown requested over control interface'));
        process.once('SIGINT', () => shutdown('SIGINT'));
        process.once('SIGTERM', () => shutdown('SIGTERM'));
        process.once('SIGHUP', () => shutdown('SIGHUP'));
        process.on('uncaughtException', (e) => {
            logger.error(`uncaught exception: ${e.stack ?? e.message}`);
            shutdown('fatal error', 1);
        });
        process.on('unhandledRejection', (e) => {
            logger.error(`unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        });
    });
}
// Entry point for the detached background process: `node dist/src/daemon/main.js [--config f] [--host h] [--port p]`
const isEntry = process.argv[1] !== undefined && (() => {
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
})();
if (isEntry) {
    runDaemon(process.argv.slice(2)).then((code) => process.exit(code));
}
//# sourceMappingURL=main.js.map