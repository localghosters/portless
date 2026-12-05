import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { ProxyServer } from '../core/proxy.js';
import { ServiceRegistry } from '../core/registry.js';
import { StateStore } from '../core/store.js';
import { IpcServer } from '../ipc/server.js';
import { cleanupEndpoint, endpointAddress, prepareEndpoint } from '../ipc/endpoint.js';
import { createControlHandler } from './control.js';
import { HealthMonitor } from './health.js';
import { silentLogger } from './logger.js';
import { ensureSecureDir, ensureToken, homePaths } from './paths.js';
import { PortlessError } from '../core/errors.js';
/**
 * Composes registry + proxy + IPC + health monitor into one process-level unit.
 * Usable in-process (tests) or as the body of the background daemon.
 */
export class Daemon extends EventEmitter {
    opts;
    registry;
    proxy;
    address = '';
    ipc;
    health;
    store;
    started = false;
    stopped = false;
    log;
    paths;
    constructor(opts) {
        super();
        this.opts = opts;
        this.log = opts.logger ?? silentLogger;
        this.paths = homePaths(opts.home);
        this.registry = new ServiceRegistry({ maxServices: opts.config.registry.maxServices });
    }
    get proxyPort() {
        return this.proxy.port;
    }
    async start() {
        if (this.started)
            throw new Error('daemon already started');
        this.started = true;
        const { config } = this.opts;
        const { home } = this.opts;
        ensureSecureDir(home);
        const token = ensureToken(this.paths.token);
        this.address = endpointAddress(home);
        // 1. Refuse to start if another daemon owns this home; clear a crashed daemon's stale socket.
        const prep = await prepareEndpoint(this.address);
        if (prep.removedStale)
            this.log.warn('removed stale control socket left by a previous daemon');
        // 2. Static services from configuration, then state restored from the previous run.
        for (const s of config.services) {
            this.registry.register({ name: s.name, host: s.host, port: s.port, source: 'config', ttlMs: null });
        }
        this.store = new StateStore(this.paths.state);
        const loaded = this.store.load();
        const warnings = [];
        if (loaded.warning) {
            warnings.push(loaded.warning);
            this.log.warn(loaded.warning);
        }
        const { restored, skipped } = this.registry.restore(loaded.services);
        for (const s of skipped) {
            warnings.push(`skipped persisted service ${s}`);
            this.log.warn(`skipped persisted service ${s}`);
        }
        if (restored > 0)
            this.log.info(`restored ${restored} service(s) from previous run`);
        this.registry.on('changed', () => this.store?.schedule(() => this.registry.list()));
        this.registry.on('registered', (s) => this.log.info(`registered '${s.name}' -> ${s.host}:${s.port} (${s.id}, ${s.source})`));
        this.registry.on('removed', (s, why) => this.log.info(`removed '${s.name}' (${s.id}): ${why}`));
        this.registry.on('status', (s, st) => this.log.info(`'${s.name}' is now ${st}`));
        // 3. Proxy: bind first so a busy port fails fast, before the control socket is created.
        this.proxy = new ProxyServer({
            host: config.server.host,
            port: config.server.port,
            table: this.registry,
            domain: config.domain,
            maxConnections: config.limits.maxConnections,
            maxHeaderBytes: config.limits.maxHeaderBytes,
            headersTimeoutMs: config.limits.headersTimeoutMs,
            upstreamTimeoutMs: config.limits.upstreamTimeoutMs,
            logger: this.log,
        });
        try {
            const l = await this.proxy.listen();
            this.log.info(`proxy listening on http://${l.host}:${l.port}`);
        }
        catch (e) {
            const err = e;
            if (err.code === 'EADDRINUSE') {
                throw new PortlessError('DAEMON_ALREADY_RUNNING', `cannot listen on ${config.server.host}:${config.server.port}: the port is already in use`);
            }
            throw e;
        }
        // 4. Control interface.
        const handler = createControlHandler({
            registry: this.registry,
            proxy: this.proxy,
            config,
            home,
            address: this.address,
            startedAt: Date.now(),
            stateWarnings: warnings,
            requestShutdown: () => setImmediate(() => this.emit('shutdown-requested')),
        });
        this.ipc = new IpcServer({ address: this.address, token, handler, unauthenticated: ['ping'], logger: this.log });
        try {
            await this.ipc.listen();
        }
        catch (e) {
            await this.proxy.close(0);
            throw e;
        }
        this.log.info(`control interface at ${this.address}`);
        // 5. Monitoring and bookkeeping.
        this.health = new HealthMonitor({ registry: this.registry, intervalMs: config.registry.healthIntervalMs, logger: this.log });
        this.health.start();
        void this.health.tick();
        fs.writeFileSync(this.paths.pid, String(process.pid), { mode: 0o600 });
        this.store.schedule(() => this.registry.list());
    }
    /** Graceful, idempotent shutdown. */
    async stop() {
        if (this.stopped || !this.started)
            return;
        this.stopped = true;
        this.log.info('shutting down');
        this.health?.stop();
        await this.ipc?.close();
        await this.proxy?.close(1500);
        try {
            this.store?.flush();
            this.store?.schedule(() => this.registry.list());
            this.store?.flush();
        }
        catch (e) {
            this.log.error(`could not save state: ${e.message}`);
        }
        if (this.address)
            cleanupEndpoint(this.address);
        try {
            if (fs.readFileSync(this.paths.pid, 'utf8') === String(process.pid))
                fs.unlinkSync(this.paths.pid);
        }
        catch {
            /* already gone */
        }
    }
}
//# sourceMappingURL=daemon.js.map