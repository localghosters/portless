import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PortlessError } from '../core/errors.js';
/**
 * Where Portless keeps its runtime data (state, control token, pid, log, socket).
 * Override with PORTLESS_HOME.
 */
export function resolveHome(env = process.env, platform = process.platform) {
    const override = env['PORTLESS_HOME'];
    if (override) {
        if (!path.isAbsolute(override))
            throw new PortlessError('UNSAFE_PATH', 'PORTLESS_HOME must be an absolute path');
        return path.normalize(override);
    }
    const home = os.homedir();
    if (platform === 'win32')
        return path.join(env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local'), 'portless');
    if (platform === 'darwin')
        return path.join(home, 'Library', 'Application Support', 'portless');
    return path.join(env['XDG_STATE_HOME'] || path.join(home, '.local', 'state'), 'portless');
}
export function homePaths(home) {
    return {
        home,
        state: path.join(home, 'state.json'),
        token: path.join(home, 'token'),
        pid: path.join(home, 'daemon.pid'),
        log: path.join(home, 'daemon.log'),
    };
}
/**
 * Creates the home directory (0700) and refuses to use one that is a symlink,
 * is not a directory, or belongs to a different user. This stops a hostile
 * local user pre-creating the path to intercept the control socket or token.
 */
export function ensureSecureDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PortlessError('UNSAFE_PATH', `${dir} is not a plain directory (symlink or file); refusing to use it`);
    }
    if (process.platform === 'win32')
        return;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new PortlessError('UNSAFE_PATH', `${dir} is owned by another user (uid ${st.uid}); refusing to use it`);
    }
    if ((st.mode & 0o077) !== 0)
        fs.chmodSync(dir, 0o700);
}
/** Reads the control token, creating it (0600, 256 random bits) on first use. */
export function ensureToken(file) {
    try {
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
            fs.writeSync(fd, crypto.randomBytes(32).toString('hex'));
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch (e) {
        if (e.code !== 'EEXIST')
            throw e;
    }
    return readToken(file);
}
export function readToken(file) {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile())
        throw new PortlessError('UNSAFE_PATH', `${file} is not a regular file`);
    if (process.platform !== 'win32') {
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
            throw new PortlessError('UNSAFE_PATH', `${file} is owned by another user; refusing to trust it`);
        }
        if ((st.mode & 0o077) !== 0)
            fs.chmodSync(file, 0o600);
    }
    const t = fs.readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(t))
        throw new PortlessError('UNSAFE_PATH', `${file} does not contain a valid token; delete it to regenerate`);
    return t;
}
//# sourceMappingURL=paths.js.map