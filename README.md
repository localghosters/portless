# Portless

Name-based routing for local development services.

Instead of remembering `localhost:3000`, `localhost:4000` and `localhost:5173`, run your services under names and open them as `http://frontend.localhost:1355`, `http://api.localhost:1355`, and so on. Portless is a small reverse proxy plus a background daemon and a CLI. It assigns each service a free port, routes requests by hostname, and cleans up when a service goes away.

```text
$ portless run frontend -- npm run dev

Portless
--------------------------------
Service:  frontend
Target:   http://127.0.0.1:34949
URL:      http://frontend.localhost:1355
Status:   Starting (waiting for the service to listen)
--------------------------------
```

## Status

Version 0.1.0, first release. It is implemented in TypeScript, has no runtime dependencies, and requires Node.js 22 or newer.

**Tested on Linux x64 with Node.js 22.23 only.** The code contains Windows (named pipe, `taskkill`) and macOS paths, but they have not been run. Treat them as untested. See [Known limitations](#known-limitations).

## Install

From a checkout:

```sh
npm install        # dev dependencies only: typescript, @types/node
npm run build
npm pack           # produces localghosters-portless-0.1.0.tgz
npm install -g ./localghosters-portless-0.1.0.tgz
portless --version
```

The package is not published to the npm registry yet. The tarball has no runtime dependencies, so it installs offline.

## Quick start

```sh
portless start                                    # start the daemon (port 1355)
portless run frontend -- npm run dev              # in one terminal
portless run api -- python app.py                 # in another
portless list
curl http://api.localhost:1355/
portless stop api
```

`portless run` gives the command a free port through the `PORT` environment variable and also sets `HOST=127.0.0.1` (unless already set), `PORTLESS_NAME` and `PORTLESS_URL`. For tools that do not read `PORT`, use the `{port}` placeholder:

```sh
portless run web -- vite --port {port} --strictPort
```

If the daemon is not running, `portless run` starts it.

A complete example with two services (HTTP, a cross-hostname fetch and a WebSocket) is in [`examples/two-services`](examples/two-services). `scripts/demo.sh` runs it end to end.

## How it works

- The **daemon** listens on `127.0.0.1:1355`. It looks at the `Host` header of each request, and `<name>.localhost` is forwarded to the port registered for `<name>`.
- **`portless run`** registers the service, starts your command, and sends a heartbeat every second. If the runner dies, the registration expires after 10 seconds.
- A **health monitor** probes each registered port and tracks `starting`, `running` and `unreachable`.
- The CLI talks to the daemon over a Unix domain socket (a named pipe on Windows), authenticated with a token in a user-only file.

Details are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Name resolution

`*.localhost` is reserved for loopback (RFC 6761), and many clients resolve it themselves without DNS. What we observed:

| Client | Result |
|---|---|
| curl 8.5 | works |
| Chromium (Playwright build 1243) | works, including `fetch` across hostnames and WebSockets |
| Node.js `dns.lookup` on the test machine | **does not resolve** (`ENOTFOUND`) |
| Firefox, Safari, Edge, macOS, Windows | not tested |

If a tool that uses the operating system resolver cannot find `x.localhost`, run `portless doctor --print-hosts`. It prints `/etc/hosts` lines for you to add yourself. **Portless never modifies your hosts file or DNS settings.**

The URL contains the port (`:1355`) because binding port 80 needs elevated privileges on most systems. You can choose any port with `--port` or `[server] port`, including 80 if your system allows it.

## Documentation

- [CLI reference](docs/cli.md)
- [Configuration reference](docs/configuration.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Architecture](ARCHITECTURE.md)
- [Security model](SECURITY.md)
- [Contributing](CONTRIBUTING.md)

## Implemented

- Hostname-based HTTP/1.1 reverse proxy with streaming bodies, concurrent requests and WebSocket upgrades.
- Service registry with unique ids, explicit name-collision handling, heartbeat expiry, health probing, and atomic persisted state.
- Background daemon with graceful shutdown, crash recovery (stale socket cleanup, state restore, runner re-registration) and an authenticated local control interface.
- CLI: `start`, `shutdown`, `run`, `register`, `list`, `inspect`, `stop`, `status`, `doctor`.
- Layered configuration (defaults, `portless.toml`, environment, flags) with line-numbered validation errors.
- 139 automated tests using real sockets, real HTTP servers and real daemon and runner processes, including `SIGKILL` recovery.

## Known limitations

- **Platforms:** only Linux has been tested. Windows named pipes, process termination via `taskkill`, `shell: true` command spawning, and macOS behaviour are unverified.
- **Orphaned children:** if a `portless run` process is killed with `SIGKILL`, its registration expires correctly, but the child process keeps running because Node cannot make a child die with its parent. Stopping and normal exits clean up properly.
- **Process trees:** `stop` and `SIGTERM` signal the direct child only. Wrappers that do not forward signals can leave grandchildren behind.
- **HTTP scope:** HTTP/1.1 over plain HTTP only. No HTTPS, no HTTP/2. Informational `1xx` responses from upstreams are not forwarded. Upstream connections are not kept alive. Absolute-form request targets are rejected.
- **`Host` is preserved**, not rewritten to the target. Dev servers with strict host allow-lists need `*.localhost` allowed.
- **WebSockets:** tested with a hand-written RFC 6455 server, with Chromium, and with the example app. Not tested against `ws`, socket.io or other libraries. Upgrades other than `websocket` are refused.
- **Port assignment** probes for a free port and then releases it, so there is a small window in which another process could take it.
- **Configuration** is read at daemon start. Changes need a restart. The TOML parser supports a documented subset only.
- **Stop latency:** `portless stop` on a supervised service takes up to about one second (the next heartbeat).
- **Types:** the build uses `@types/node` 26 while the tested runtime is Node 22, so type-checking can accept APIs that Node 22 lacks.
- **Distribution:** an npm tarball only. No standalone binaries.
- **Logs:** the daemon log is rotated only when it exceeds 1 MiB at daemon start.

## Next milestones

1. Run and fix the suite on macOS and Windows in CI.
2. Standalone binaries (Node single executable applications).
3. Locally trusted HTTPS.
4. Wildcard subdomains and per-project namespaces (`api.myproject.localhost`).
5. Process-group handling for clean tree termination.
6. Config reload without restart.
7. Docker and service-discovery integrations; Go and Python SDKs over the control protocol.

## License

MIT. See [LICENSE](LICENSE).
