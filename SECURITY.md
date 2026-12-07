# Security

Portless is a local development tool. Its threat model is a normal developer workstation: other local users, other processes of the same user, and web pages in the user's browser. It is not designed to be exposed to untrusted networks.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's "Report a vulnerability" feature on the `LocalGhosters/portless` repository rather than a public issue. Include the version, platform, and steps to reproduce.

## Security model

| Concern | Measure |
|---|---|
| Network exposure | The proxy listens on `127.0.0.1` by default. A non-loopback `server.host` is rejected unless `server.allow_remote = true`, and `portless doctor` warns about it. |
| DNS rebinding | Only `Host: <name>.localhost` and bare `localhost` are served. Any other host, including bare IPs and attacker domains that resolve to 127.0.0.1, gets `403` and never reaches a service. |
| SSRF / arbitrary destinations | Targets must be `localhost`, `127.0.0.0/8` or `::1`. This is enforced on registration, on restore from the state file, and in configuration. `0.0.0.0`, private ranges, link-local and public addresses are refused. A target may not be the proxy's own port. |
| Untrusted local clients registering services | The control interface is a Unix domain socket (mode 0600) inside a home directory that must be mode 0700 and owned by the current user. Every method except `ping` also requires a 256-bit token read from a 0600 file; comparison is constant-time. |
| Hostile pre-created paths | The home directory, socket and token must be plain (non-symlink) entries owned by the current user, otherwise Portless refuses to run. A non-socket file at the socket path is never deleted. `PORTLESS_HOME` must be absolute. |
| Malformed HTTP | Node's strict parser is used (`insecureHTTPParser` off); conflicting `Content-Length` and `Transfer-Encoding` are rejected; header size, header timeout and connection count are limited; absolute-form request targets and non-WebSocket upgrades (such as h2c) are refused. |
| Header trust | Client `X-Forwarded-*` headers are replaced. Hop-by-hop headers are not forwarded in either direction. |
| Injection in error pages and logs | Reflected names are HTML-escaped; error responses set `X-Content-Type-Options: nosniff`; log messages have control characters stripped; error messages for hostile input are printable ASCII. |
| Control channel abuse | Message size is capped at 1 MiB, parameters are validated, idle connections time out, internal errors are not detailed to clients. |
| Persisted state tampering | State is re-validated through the normal registration path on load; invalid or non-loopback entries are skipped and reported. |
| Secrets | Configuration holds no secrets. The only secret is the control token, stored 0600 in the home directory. |

Each of these is covered by automated tests; see `test/proxy.test.ts`, `test/validate.test.ts`, `test/daemon.test.ts` and `test/config.test.ts`.

## Known limitations

- **Same-user processes are trusted.** Any process running as your user can read the token file and control the daemon, just as it could read your other files. Portless does not try to defend against that.
- **Root and administrators** can do anything.
- **Windows:** the named pipe relies on default pipe permissions plus the token. The token file relies on the permissions of the user's profile directory. This has not been tested on Windows, and Portless does not set an explicit pipe ACL.
- **macOS:** socket file permissions are not enforced by the kernel on all versions; protection there comes from the 0700 parent directory and the token. Not tested.
- **Services are reachable by any local process.** The services you run listen on loopback ports and Portless does not add authentication in front of them. Any local process or browser page that can send `Host: name.localhost` to the proxy can reach them, as with any `localhost` service. Browsers enforce the same-origin policy between `a.localhost` and `b.localhost`, but your services' CORS settings still apply.
- **`allow_remote`** disables the network-exposure protection. The proxy has no authentication of its own.
- **Ports are probed then released.** Another local process can take a port between selection and use.
- **Orphaned children.** After a `SIGKILL` of `portless run`, the supervised process keeps running unregistered.
- **Dependencies:** there are no runtime dependencies. The build uses TypeScript and `@types/node`.
- **No TLS.** All traffic is plain HTTP on loopback.
