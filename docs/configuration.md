# Configuration reference

Portless works with no configuration. A project can add a `portless.toml`; the daemon looks for it in the directory where `portless start` runs and in its parents.

```toml
[server]
host = "127.0.0.1"
port = 1355

[services.frontend]
target = "127.0.0.1:5173"

[services.api]
target = "127.0.0.1:8000"
```

## Precedence

Lowest to highest:

1. built-in defaults
2. `portless.toml` (or the file named by `--config` or `PORTLESS_CONFIG`)
3. `PORTLESS_*` environment variables
4. command-line flags (`--port`, `--host`)

All problems are reported together, with file and line:

```
portless: invalid configuration:
  /work/portless.toml:3: unknown key 'prot' in [server] (did you mean 'port'?)
  /work/portless.toml:9: target host '10.0.0.1' is not a loopback address; ...
```

## `[server]`

| Key | Default | Environment | Notes |
|---|---|---|---|
| `host` | `"127.0.0.1"` | `PORTLESS_HOST` | IP address or `localhost`. Non-loopback values require `allow_remote`. |
| `port` | `1355` | `PORTLESS_PORT` | 0-65535. `0` picks a free port (mainly for tests). |
| `allow_remote` | `false` | `PORTLESS_ALLOW_REMOTE` | Must be `true` to listen beyond loopback. Doing so exposes every registered service to the network. |

## `[limits]`

| Key | Default | Environment | Notes |
|---|---|---|---|
| `max_connections` | `1024` | `PORTLESS_MAX_CONNECTIONS` | Concurrent client connections to the proxy. |
| `max_header_bytes` | `16384` | `PORTLESS_MAX_HEADER_BYTES` | Larger request headers get `431`. |
| `headers_timeout_ms` | `15000` | `PORTLESS_HEADERS_TIMEOUT_MS` | Time a client has to send complete headers. |
| `upstream_timeout_ms` | `30000` | `PORTLESS_UPSTREAM_TIMEOUT_MS` | Wait for the service's response headers (or WebSocket handshake) before answering `504`. `0` disables. Streaming responses are not time-limited once started. |

Request bodies are streamed, not buffered, so there is no body size limit.

## `[registry]`

| Key | Default | Environment | Notes |
|---|---|---|---|
| `health_interval_ms` | `1000` | `PORTLESS_HEALTH_INTERVAL_MS` | How often services are probed and expired. |
| `max_services` | `256` | `PORTLESS_MAX_SERVICES` | |

## `[services.<name>]`

Static services that exist whenever the daemon runs, with no process management and no expiry.

| Key | Required | Notes |
|---|---|---|
| `target` | yes | `5173`, `:5173`, `host:port` or `http://host:port`. Loopback only. May not point at the proxy's own port. |

`<name>` must be a lowercase hostname label: `a-z`, `0-9` and `-`, 1-63 characters, not starting or ending with `-`, and not containing `--` in the third and fourth position.

## TOML support

A subset is supported: comments, bare and quoted keys, dotted keys, `[tables]`, basic and literal strings, integers (with `_`), booleans and arrays of those. Floats, dates, inline tables, `[[arrays of tables]]` and multi-line strings are rejected with a line-numbered error instead of being misparsed.

## Changing configuration

Configuration is read when the daemon starts: `portless shutdown && portless start`.
