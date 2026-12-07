# Architecture

Portless is three cooperating pieces in one npm package: a **networking engine** (reverse proxy and registry), a **daemon** that hosts the engine and a control interface, and a **CLI** that talks to the daemon. The engine does not import anything from the daemon, IPC or CLI layers.

```
src/core/     errors, validate, router, registry, store, proxy      (no I/O dependencies upward)
src/ipc/      protocol (NDJSON), endpoint (socket | pipe), server, client
src/config/   TOML-subset parser, layered configuration loader
src/daemon/   secure home paths, control handlers, health monitor, Daemon, entry point
src/cli/      commands, run supervisor, doctor, output helpers
```

Dependency direction: `cli -> daemon -> ipc, config, core`. `core` depends on nothing but Node built-ins.

## Language decision: TypeScript on Node.js

The first plan was Go. This environment had no Go toolchain and no network, so the implementation moved to TypeScript. The trade-offs, written down so they can be revisited:

| | Go | TypeScript / Node.js |
|---|---|---|
| Distribution | single static binary | needs Node 22+; npm tarball today, single executable possible later |
| Reverse proxy | `httputil.ReverseProxy` | `node:http` plus about 480 lines of careful header and socket handling |
| Concurrency | goroutines | event loop; adequate for local development traffic |
| WebSocket tunnelling | `Hijacker` | raw socket piping via the `upgrade` event |
| Dependencies | stdlib | none at runtime (a TOML subset parser is hand-written) |

Node is a reasonable fit for a developer tool whose users already have it, and the proxy never parses WebSocket frames, so no WebSocket library is needed. The cost is that the "no Node.js required" property of a Go build is lost.

## Core

### Router (`core/router.ts`)

`routeHost(hostHeader, table, domain)` is a pure function that returns one of: `service`, `index`, `unknown-service`, `forbidden-host`, `bad-host`. Only `<name>.localhost` (one label) and bare `localhost` are served. Everything else is refused, which is the DNS-rebinding defence. The proxy sees the registry only through the `RouteTable` interface (`lookup`, `names`).

### Registry (`core/registry.ts`)

An in-memory map by id and by name with an injectable clock. It has no timers and no I/O: `expireStale()` is called by the health monitor, which keeps expiry deterministic in tests.

- Ids are `svc_` plus random hex. Callers may supply an id (used when a runner re-registers); duplicates are rejected.
- Name collisions throw `NAME_COLLISION` unless `replace` is set, which removes the old record with reason `replaced`.
- `ttlMs: null` means the registration never expires (static and manually registered services). Otherwise it expires `ttlMs` after the last heartbeat. `lookup()` also treats a lapsed record as absent before the sweep runs.
- `restore()` re-validates every persisted record through the same `register()` path. Invalid entries are skipped and reported.
- Records returned to callers are clones.

### Proxy (`core/proxy.ts`)

A `node:http` server using the strict HTTP parser. For each request:

1. Route by `Host`. Reject non-origin-form request targets.
2. Build upstream headers from `rawHeaders` (a flat list, which preserves duplicate headers and order): drop hop-by-hop headers and anything named by `Connection`, drop `Expect`, replace client-supplied `X-Forwarded-*`, and keep the original `Host`.
3. Create a new upstream connection per request (no keep-alive pool, which avoids stale-socket races), pipe the request body in and the response out. Bodies are streamed, never buffered.
4. Map failures: refused while `starting` gives 503 with `Retry-After`, refused otherwise gives 502, no headers within `upstream_timeout_ms` gives 504. Errors after headers were sent destroy the client socket instead of sending a second response.
5. Client disconnect cancels the upstream request.

WebSocket: on `upgrade`, only `Upgrade: websocket` is accepted (h2c and others get 501). The proxy performs the upstream handshake, relays the `101` response raw, writes any bytes already buffered in each direction, then pipes the two sockets. It never reads frames. A non-101 answer from the service is relayed as an ordinary response. Upgraded sockets are tracked so `close()` can tear them down.

Limits: `maxHeaderSize`, `headersTimeout` (with a matching check interval, because Node's default check interval is 30 seconds), `maxConnections`, upstream timeout. `requestTimeout` is disabled so long uploads are not cut off.

### Store (`core/store.ts`)

`state.json` is written to a temp file (mode 0600) and renamed over the target, debounced. Registrations from configuration are not persisted. A corrupt file is renamed aside with a warning rather than blocking startup.

## IPC

Newline-delimited JSON over a stream socket, one request per connection from the CLI.

```
{"id":1,"token":"<hex>","method":"register","params":{...}}
{"id":1,"ok":true,"result":{...}}   |   {"id":1,"ok":false,"error":{"code":"NAME_COLLISION","message":"..."}}
```

Methods: `ping` (the only unauthenticated one), `status`, `list`, `inspect`, `register`, `deregister`, `heartbeat`, `stop`, `stopAll`, `shutdown`. Lines are capped at 1 MiB, idle connections time out, parameters are validated field by field, and non-`PortlessError` failures are logged but reported to the peer only as `INTERNAL`.

The only platform-specific piece is the address (`ipc/endpoint.ts`): a Unix domain socket `<home>/portless.sock` on Linux and macOS, and `\\.\pipe\portless-<user>-<hash of home>` on Windows. Server and client use `net` for both. The Windows address format is unit-tested; the Windows runtime behaviour has not been run.

## Daemon

`Daemon` start order matters:

1. Create the home directory (0700), verify it is not a symlink and is owned by the current user, create or read the token.
2. `prepareEndpoint`: if a live daemon answers on the socket, fail. If the socket file is stale (connection refused), remove it. Never remove a non-socket file.
3. Register configuration services, then restore persisted state.
4. Bind the proxy port. If it is busy, fail before touching the control socket.
5. Start the control server and the health monitor, write the pid file.

`stop()` is idempotent: stop monitoring, close the control server, close the proxy (grace period then destroy remaining sockets, including WebSocket tunnels), flush state, remove the socket and pid file.

The **health monitor** is the only writer of `running` and `unreachable`: it sweeps expired registrations, then TCP-probes every target. `starting` becomes `unreachable` only after a 30 second grace period.

## Service lifecycle (`cli/runner.ts`)

`portless run` is a supervisor that stays in the foreground:

1. Pick a free port (or use `--port`), register with a 10 second TTL and `source: run`, print the banner.
2. Spawn the command with inherited stdio and `PORT`, `HOST`, `PORTLESS_*` in its environment.
3. Heartbeat every second. The reply carries `stopRequested`. On `NOT_FOUND` (daemon restarted without the record, or it expired) it re-registers with the same id. On connection failure it keeps the child running and retries.
4. On child exit, deregister and exit with the child's code.

`portless stop <name>` sets `stopRequested` in the daemon; the runner sees it on its next heartbeat and terminates its child (`SIGTERM`, then `SIGKILL` after 5 seconds; `taskkill /T /F` on Windows). This design means the daemon never sends signals to arbitrary PIDs, which avoids PID-reuse hazards and works the same on every platform. The cost is up to one second of stop latency.

The child is deliberately not detached into its own process group: a background process group that reads the terminal is stopped by `SIGTTIN`, which would break interactive dev servers. The consequence is that signals reach the direct child only; see Known limitations in the README.

## Configuration

`config/toml.ts` is a strict parser for a documented TOML subset that reports line numbers and uses null-prototype tables. `config/config.ts` validates against a schema (unknown keys are errors with "did you mean" hints) and applies defaults, file, `PORTLESS_*` environment and flags in that order, collecting all errors before failing.

## Future compatibility

These are not implemented. The notes say where they would attach.

- **HTTPS with local certificates:** a second listener in `ProxyServer` using `https.createServer`; the router and registry are unaffected.
- **Wildcard subdomains / project environments:** `routeHost` is the single place that maps hostnames to services; extend it to match `*.name.localhost` or `name.project.localhost`. Service names are single labels today.
- **Docker / Kubernetes:** `register` already accepts any loopback target, so a port-forward or container port published on loopback works. Discovery would be a new source alongside `config`, `run` and `register`.
- **Service discovery API and other SDKs:** the control protocol is language-neutral NDJSON. An SDK needs only the home directory convention, the token file and the methods above.
- **Health and observability:** `ProxyStats` and the registry's `status` events are the hook points.
- **Cross-machine:** blocked today by design (loopback-only targets, loopback-only listener unless `allow_remote`); it would need authentication on the proxy itself.
