import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { PortlessError } from '../core/errors.js';
import { validateServiceName } from '../core/validate.js';
import { banner, c, err, out } from './output.js';
export const HEARTBEAT_MS = 1000;
export const SERVICE_TTL_MS = 10_000;
export function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });
}
/**
 * Supervises one service: registers it, runs the command with PORT set, keeps
 * the registration alive with heartbeats, and cleans up when the process ends
 * or `portless stop` asks it to. Resolves with the exit code for this CLI.
 */
export async function runService(d, o) {
    validateServiceName(o.name);
    if (o.command.length === 0)
        throw new PortlessError('INVALID_PARAMS', 'no command given (usage: portless run <name> -- <command>)');
    const port = o.port ?? (await freePort());
    const argv = o.command.map((a) => a.replaceAll('{port}', String(port)));
    const owner = { runnerPid: process.pid, command: o.command, cwd: process.cwd() };
    const registerParams = (id) => ({
        name: o.name,
        host: '127.0.0.1',
        port,
        ttlMs: SERVICE_TTL_MS,
        source: 'run',
        owner,
        replace: id ? false : o.force === true,
        ...(id ? { id } : {}),
    });
    let svc = await d.call('register', registerParams());
    out(banner([
        ['Service', o.name],
        ['Target', `http://127.0.0.1:${port}`],
        ['URL', c.cyan(svc.url)],
        ['Status', 'Starting (waiting for the service to listen)'],
    ]));
    const env = {
        ...process.env,
        PORT: String(port),
        PORTLESS_NAME: o.name,
        PORTLESS_PORT: String(port),
        PORTLESS_URL: svc.url,
    };
    // Keep dev servers on loopback unless the user chose otherwise.
    if (!env['HOST'])
        env['HOST'] = '127.0.0.1';
    const win = process.platform === 'win32';
    const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env, shell: win, windowsHide: false });
    let exiting = false;
    let killTimer;
    const terminate = (signal) => {
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        if (win && child.pid)
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else
            child.kill(signal);
        if (!killTimer && !win) {
            killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
            killTimer.unref();
        }
    };
    let lostContact = false;
    let collisionWarned = false;
    let busy = false;
    const beat = async () => {
        if (busy || exiting)
            return;
        busy = true;
        try {
            const r = await d.call('heartbeat', { id: svc.id });
            if (lostContact) {
                lostContact = false;
                err(c.dim('portless: reconnected to the daemon'));
            }
            if (r.stopRequested && !exiting) {
                err(c.dim(`portless: stop requested for '${o.name}'`));
                exiting = true;
                terminate('SIGTERM');
            }
        }
        catch (e) {
            const code = e instanceof PortlessError ? e.code : '';
            if (code === 'NOT_FOUND') {
                // The daemon restarted without our registration (or it expired): register again, same id.
                try {
                    svc = await d.call('register', registerParams(svc.id));
                    err(c.dim(`portless: re-registered '${o.name}'`));
                    collisionWarned = false;
                }
                catch (e2) {
                    if (!collisionWarned) {
                        collisionWarned = true;
                        err(c.yellow(`portless: could not re-register '${o.name}': ${e2.message}`));
                    }
                }
            }
            else if (!lostContact) {
                lostContact = true;
                err(c.yellow(`portless: lost contact with the daemon (${e.message}); '${o.name}' keeps running and will be re-registered when it returns`));
            }
        }
        finally {
            busy = false;
        }
    };
    const timer = setInterval(() => void beat(), HEARTBEAT_MS);
    // Ctrl-C reaches the child directly through the terminal; other signals are forwarded.
    const onSigint = () => {
        exiting = true;
        if (!killTimer) {
            killTimer = setTimeout(() => child.kill('SIGTERM'), 5000);
            killTimer.unref();
        }
    };
    const onTerm = () => {
        exiting = true;
        terminate('SIGTERM');
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onTerm);
    const result = await new Promise((resolve) => {
        child.once('error', (e) => {
            err(`portless: cannot run '${argv[0]}': ${e.code === 'ENOENT' ? 'command not found' : e.message}`);
            resolve(127);
        });
        child.once('exit', (code, signal) => {
            if (code !== null)
                resolve(code);
            else
                resolve(128 + ((signal && os.constants.signals[signal]) || 0));
        });
    });
    exiting = true;
    clearInterval(timer);
    if (killTimer)
        clearTimeout(killTimer);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onTerm);
    try {
        await d.call('deregister', { ref: svc.id });
    }
    catch {
        /* already removed (stop, expiry) or daemon gone: nothing to clean */
    }
    return result;
}
//# sourceMappingURL=runner.js.map