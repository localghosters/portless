# Contributing

Thanks for helping. Portless is small on purpose: please read [ARCHITECTURE.md](ARCHITECTURE.md) first and keep changes within its layering (`core` must not import from `ipc`, `daemon` or `cli`).

## Setup

Requirements: Node.js 22 or newer.

```sh
npm install      # dev dependencies only
npm run build    # tsc -> dist/
npm test         # build, then node --test over dist/test
```

The suite takes about a minute: it starts real daemons and runner processes. Tests use `node:test`; there is no extra test framework.

## Tests

- Test real behaviour. Use real sockets, real HTTP servers and real child processes. Do not mock the networking layer.
- Every behaviour change needs a test that fails without the change. A quick way to check: edit the compiled output in `dist/`, break the behaviour, and confirm the relevant test fails.
- Tests must clean up after themselves. A leaked child process keeps `node --test` from exiting.
- Use short temporary directories (`test/helpers.ts: tmpDir`); Unix socket paths are limited to about 100 bytes.
- Do not write tests that cannot fail (for example a regular expression that matches the empty string).
- The sandbox where this was first developed cannot resolve `*.localhost` through the system resolver, so tests send requests to `127.0.0.1` with an explicit `Host` header.

## Code guidelines

- No runtime dependencies without a written justification in the pull request.
- Validate everything that crosses a trust boundary: IPC parameters, the state file, configuration, request headers.
- Errors that users can act on should be `PortlessError`s with a stable `code` and a message that says what to do.
- Do not silently change system configuration. Anything touching hosts files, DNS or certificates must be opt-in and explain what it changes.
- Strict TypeScript (`noUncheckedIndexedAccess` is on). No `any` in `src/core`.

## Platforms

Only Linux has been tested. If you can run the suite on macOS or Windows, results and fixes are especially welcome. Please include the Node version and the output of `portless doctor`.

## Pull requests

Describe what changed and how you verified it. Note any behaviour that is untested. Update the relevant document in `docs/`, the README's limitations list, or `SECURITY.md` when behaviour changes.

## Releases

Version in `package.json`, `npm run build && npm pack`. Install the resulting tarball into an empty directory and run `scripts/demo.sh` logic against it before publishing.
