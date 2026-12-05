# CLI reference

Run `portless help` for a summary. Exit codes: `0` success, `1` runtime error, `2` usage error. `portless run` exits with the exit code of the command it ran. `portless status` exits `1` when the daemon is not running.

## `portless start`

```
portless start [--port <n>] [--host <addr>] [--config <file>] [--foreground]
```

Starts the daemon in the background and waits until its control interface answers. Configuration is validated first, so mistakes are reported in the terminal. If the daemon is already running it says so and exits `0`.

- `--foreground` runs the daemon in the current terminal, logging to stderr. Stop it with Ctrl-C.
- `--port` and `--host` override the configuration file and environment.
- A non-loopback `--host` is refused unless `server.allow_remote` is set (see [configuration](configuration.md)).

The daemon log is `<home>/daemon.log`.

## `portless run`

```
portless run <name> [--port <n>] [--force] -- <command> [args...]
```

Registers `<name>`, runs the command in the foreground with inherited stdio, keeps the registration alive, and removes it when the command exits.

- Environment given to the command: `PORT`, `HOST` (only if not already set; `127.0.0.1`), `PORTLESS_NAME`, `PORTLESS_PORT`, `PORTLESS_URL`.
- `{port}` in any argument is replaced with the assigned port.
- `--port` uses a fixed port instead of a free one.
- `--force` replaces an existing service with the same name. Without it a collision is an error.
- Starts the daemon if it is not running.
- Ctrl-C reaches the command through the terminal. `SIGTERM` and `SIGHUP` sent to `portless run` are forwarded to the command. A command that ignores termination is killed after 5 seconds.
- If the daemon restarts, `portless run` re-registers the service automatically.

## `portless register`

```
portless register <name> <target> [--force]
```

Registers a service that is already running and not managed by Portless. `<target>` is `5173`, `:5173`, `127.0.0.1:5173`, `[::1]:5173` or `http://localhost:5173`. Only loopback targets are accepted. Registrations made this way do not expire; remove them with `portless stop <name>`.

## `portless list`

```
portless list [--json]
```

Shows name, URL, target, status and uptime. Statuses: `starting` (registered, not listening yet), `running`, `unreachable` (stopped listening, or never came up within 30 seconds), `stopping`.

## `portless inspect`

```
portless inspect <name> [--json]
```

Shows the id, source (`run`, `register` or `config`), timestamps, heartbeat TTL, runner pid, command, working directory and metadata. `<name>` may also be a service id (`svc_...`).

## `portless stop`

```
portless stop <name> [--force]
portless stop --all [--force]
```

For a service started with `portless run`, asks its runner to stop the command and waits up to 10 seconds. For `register`ed or configuration-defined services it removes the registration (configuration services return when the daemon restarts). `--force` removes the registration immediately without waiting for the runner.

## `portless status`

```
portless status [--json]
```

Daemon pid, uptime, proxy address, service counts, request counters, configuration file and control socket.

## `portless shutdown`

Stops the daemon gracefully. Registrations of `register`ed and `run` services are saved and restored on the next start.

## `portless doctor`

```
portless doctor [--print-hosts]
```

Checks Node version, platform, configuration, home directory permissions, control socket path, daemon state (including a stale socket), proxy port availability, non-loopback exposure, `*.localhost` resolution, and unreachable services. Exits `1` if any check fails. `--print-hosts` prints optional hosts-file lines and changes nothing.

## Environment

| Variable | Purpose |
|---|---|
| `PORTLESS_HOME` | Data directory (absolute path). Default: `~/.local/state/portless` (Linux, honours `XDG_STATE_HOME`), `~/Library/Application Support/portless` (macOS), `%LOCALAPPDATA%\portless` (Windows). |
| `PORTLESS_CONFIG` | Path of a configuration file. |
| `PORTLESS_LOG_LEVEL` | Daemon log level: `debug`, `info`, `warn`, `error`. |
| `NO_COLOR` | Disable colour output. |
| `PORTLESS_HOST`, `PORTLESS_PORT`, ... | Configuration overrides; see [configuration](configuration.md). |
