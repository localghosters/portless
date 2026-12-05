import os from 'node:os';
import { PortlessError } from '../core/errors.js';
import { validateOwner } from '../core/registry.js';
import { isLoopbackHost } from '../core/validate.js';
import { VERSION } from '../version.js';
export function serviceUrl(name, domain, proxyPort) {
    return `http://${name}.${domain}${proxyPort === 80 ? '' : ':' + proxyPort}`;
}
/** Builds the daemon's IPC method table. All params are treated as untrusted input. */
export function createControlHandler(ctx) {
    const now = ctx.now ?? Date.now;
    const view = (r) => ({
        ...r,
        url: serviceUrl(r.name, ctx.config.domain, ctx.proxy.port),
        uptimeMs: Math.max(0, now() - r.registeredAt),
    });
    const stopOne = (rec, force) => {
        // Supervised services are stopped by their runner (it sees stopRequested on its next
        // heartbeat); everything else has no process for us to stop, so it is simply deregistered.
        if (rec.source === 'run' && rec.owner && !force) {
            ctx.registry.requestStop(rec.id);
            return { name: rec.name, id: rec.id, stopping: true };
        }
        ctx.registry.deregister(rec.id);
        return { name: rec.name, id: rec.id, stopping: false };
    };
    return (method, rawParams) => {
        const p = asObject(rawParams);
        switch (method) {
            case 'ping':
                return { pong: true };
            case 'status': {
                const list = ctx.registry.list();
                const byStatus = {};
                for (const s of list)
                    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
                return {
                    version: VERSION,
                    pid: process.pid,
                    startedAt: ctx.startedAt,
                    uptimeMs: now() - ctx.startedAt,
                    node: process.version,
                    platform: `${os.platform()}-${os.arch()}`,
                    home: ctx.home,
                    controlAddress: ctx.address,
                    proxy: {
                        host: ctx.config.server.host,
                        port: ctx.proxy.port,
                        domain: ctx.config.domain,
                        stats: { ...ctx.proxy.stats },
                    },
                    config: { file: ctx.config.sources.file ?? null, env: ctx.config.sources.env, overrides: ctx.config.sources.overrides },
                    services: { total: list.length, byStatus },
                    warnings: ctx.stateWarnings,
                };
            }
            case 'list':
                return { services: ctx.registry.list().map(view) };
            case 'inspect':
                return view(mustFind(ctx.registry, str(p, 'ref')));
            case 'register': {
                const source = p['source'] === 'run' ? 'run' : 'register';
                const target = optStr(p, 'target');
                const port = p['port'];
                // Refuse to route to ourselves.
                if (target !== undefined)
                    assertNotSelf(target, ctx.proxy.port);
                else if (typeof port === 'number' && port === ctx.proxy.port && typeof p['host'] === 'string' && isLoopbackHost(p['host'])) {
                    throw new PortlessError('INVALID_TARGET', 'target is the Portless proxy itself (routing loop)');
                }
                const rec = ctx.registry.register({
                    name: p['name'],
                    source,
                    ...(target !== undefined ? { target } : { host: p['host'], port: port }),
                    ...(p['ttlMs'] !== undefined ? { ttlMs: p['ttlMs'] } : {}),
                    ...(p['id'] !== undefined ? { id: p['id'] } : {}),
                    ...(p['metadata'] !== undefined ? { metadata: p['metadata'] } : {}),
                    ...(p['owner'] !== undefined ? { owner: validateOwner(p['owner']) } : {}),
                    replace: p['replace'] === true,
                });
                return view(rec);
            }
            case 'deregister':
                return view(ctx.registry.deregister(str(p, 'ref')));
            case 'heartbeat':
                return ctx.registry.heartbeat(str(p, 'id'));
            case 'stop':
                return stopOne(mustFind(ctx.registry, str(p, 'ref')), p['force'] === true);
            case 'stopAll':
                return { results: ctx.registry.list().map((r) => stopOne(r, p['force'] === true)) };
            case 'shutdown':
                ctx.requestShutdown();
                return { ok: true };
            default:
                throw new PortlessError('INVALID_REQUEST', `unknown method '${method.slice(0, 32)}'`);
        }
    };
}
function mustFind(reg, ref) {
    const r = reg.find(ref);
    if (!r)
        throw new PortlessError('NOT_FOUND', `no service named or identified '${ref.slice(0, 64)}'`);
    return r;
}
function assertNotSelf(target, proxyPort) {
    const m = /:(\d{1,5})\/?$/.exec(target.trim());
    const host = target.trim().replace(/^http:\/\//i, '').replace(/:\d{1,5}\/?$/, '').replace(/^\[|\]$/g, '');
    if (m && Number(m[1]) === proxyPort && (host === '' || isLoopbackHost(host))) {
        throw new PortlessError('INVALID_TARGET', 'target is the Portless proxy itself (routing loop)');
    }
    if (/^\d+$/.test(target.trim()) && Number(target) === proxyPort) {
        throw new PortlessError('INVALID_TARGET', 'target is the Portless proxy itself (routing loop)');
    }
}
function asObject(v) {
    if (v === undefined)
        return {};
    if (typeof v !== 'object' || v === null || Array.isArray(v))
        throw new PortlessError('INVALID_PARAMS', 'params must be an object');
    return v;
}
function str(p, key) {
    const v = p[key];
    if (typeof v !== 'string' || v.length === 0 || v.length > 128)
        throw new PortlessError('INVALID_PARAMS', `'${key}' must be a non-empty string`);
    return v;
}
function optStr(p, key) {
    const v = p[key];
    if (v === undefined)
        return undefined;
    if (typeof v !== 'string')
        throw new PortlessError('INVALID_PARAMS', `'${key}' must be a string`);
    return v;
}
//# sourceMappingURL=control.js.map