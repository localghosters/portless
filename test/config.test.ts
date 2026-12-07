import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseToml, TomlError } from '../src/config/toml.js';
import { loadConfig, findConfigFile } from '../src/config/config.js';
import { PortlessError } from '../src/core/errors.js';
import { tmpDir, rmDir } from './helpers.js';

describe('TOML subset parser', () => {
  test('parses the example from the spec', () => {
    const { data } = parseToml(`
[server]
host = "127.0.0.1"
port = 1355

[services.frontend]
target = "127.0.0.1:5173"

[services.api]
target = "127.0.0.1:8000"
`);
    assert.deepEqual(JSON.parse(JSON.stringify(data)), {
      server: { host: '127.0.0.1', port: 1355 },
      services: { frontend: { target: '127.0.0.1:5173' }, api: { target: '127.0.0.1:8000' } },
    });
  });

  test('comments, literal strings, escapes, booleans, arrays, underscores, dotted keys', () => {
    const { data, lines } = parseToml(
      [
        '# top comment',
        'a = "x\\ty\\u0041" # trailing',
        "b = 'C:\\raw\\path'",
        'c = true',
        'd = 1_000',
        'e = [1, 2,',
        '  3, # comment',
        ']',
        'f.g = "dotted"',
        '"quoted key" = 1',
        '[t.u]',
        'k = false',
      ].join('\n'),
    );
    const d = JSON.parse(JSON.stringify(data));
    assert.equal(d.a, 'x\ty' + 'A');
    assert.equal(d.b, 'C:\\raw\\path');
    assert.equal(d.c, true);
    assert.equal(d.d, 1000);
    assert.deepEqual(d.e, [1, 2, 3]);
    assert.equal(d.f.g, 'dotted');
    assert.equal(d['quoted key'], 1);
    assert.equal(d.t.u.k, false);
    assert.equal(lines.get('d'), 5);
    assert.equal(lines.get('t.u.k'), 12);
  });

  test('handles CRLF line endings and a BOM', () => {
    const { data } = parseToml('\ufeff[server]\r\nport = 5\r\n');
    assert.equal(((data as Record<string, Record<string, number>>)['server'] as Record<string, number>)['port'], 5);
  });

  test('rejects unsupported and malformed syntax with line numbers', () => {
    const cases: Array<[string, RegExp, number]> = [
      ['a = 1.5', /unsupported value/, 1],
      ['a = 1979-05-27', /unsupported value/, 1],
      ['a = {x = 1}', /inline tables/, 1],
      ['[[x]]', /arrays of tables/, 1],
      ['a = """x"""', /multi-line strings/, 1],
      ['a = bareword', /strings must be quoted/, 1],
      ['a = "unterminated', /unterminated string/, 1],
      ['\n\na = ', /missing value/, 3],
      ['a = 1\na = 2', /duplicate key/, 2],
      ['[t]\n[t]\n', /defined more than once/, 2],
      ['[a]\nx = 1\n\n[a]\ny = 1', /defined more than once/, 4],
      ['a = 1\n[a]', /conflicts/, 2],
      ['a = 1 2', /unexpected/, 1],
      ['[t', /expected '\]'/, 1],
      ['a = "\\q"', /invalid escape/, 1],
      ['a = 007', /invalid integer/, 1],
      ['a = [1, 2', /unterminated array/, 1],
      ['= 1', /expected a key/, 1],
      ['a = 99999999999999999999', /out of range/, 1],
    ];
    for (const [src, re, line] of cases) {
      assert.throws(
        () => parseToml(src),
        (e: Error) => e instanceof TomlError && re.test(e.message) && e.line === line,
        `${JSON.stringify(src)} should fail with ${re} at line ${line}`,
      );
    }
  });

  test('__proto__ keys cannot pollute prototypes', () => {
    const { data } = parseToml('[__proto__]\npolluted = true\n');
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(data), null);
  });
});

describe('configuration loading', () => {
  const withDir = <T>(fn: (dir: string) => T): T => {
    const dir = tmpDir();
    try {
      return fn(dir);
    } finally {
      rmDir(dir);
    }
  };
  const write = (dir: string, text: string, name = 'portless.toml') => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const err = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      assert.ok(e instanceof PortlessError && e.code === 'CONFIG_INVALID', String(e));
      return e.message;
    }
    assert.fail('expected CONFIG_INVALID');
  };

  test('defaults apply with no file and no environment', () =>
    withDir((dir) => {
      const c = loadConfig({ cwd: dir, env: {} });
      assert.equal(c.server.host, '127.0.0.1');
      assert.equal(c.server.port, 1355);
      assert.equal(c.server.allowRemote, false);
      assert.equal(c.limits.upstreamTimeoutMs, 30000);
      assert.deepEqual(c.services, []);
      assert.equal(c.sources.file, undefined);
    }));

  test('file values override defaults; static services load', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 4000\n[limits]\nupstream_timeout_ms = 5000\n[services.web]\ntarget = "localhost:3000"\n[services.api]\ntarget = "8000"\n');
      const c = loadConfig({ cwd: dir, env: {} });
      assert.equal(c.server.port, 4000);
      assert.equal(c.limits.upstreamTimeoutMs, 5000);
      assert.deepEqual(c.services.map((s) => `${s.name}=${s.host}:${s.port}`).sort(), ['api=127.0.0.1:8000', 'web=localhost:3000']);
      assert.equal(c.sources.file, path.join(dir, 'portless.toml'));
    }));

  test('precedence: defaults < file < environment < command-line overrides', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 4000\nhost = "127.0.0.2"\n');
      assert.equal(loadConfig({ cwd: dir, env: {} }).server.port, 4000);
      const viaEnv = loadConfig({ cwd: dir, env: { PORTLESS_PORT: '5000' } });
      assert.equal(viaEnv.server.port, 5000);
      assert.equal(viaEnv.server.host, '127.0.0.2', 'untouched keys keep the file value');
      assert.deepEqual(viaEnv.sources.env, ['PORTLESS_PORT']);
      const viaFlag = loadConfig({ cwd: dir, env: { PORTLESS_PORT: '5000' }, overrides: { port: 6000 } });
      assert.equal(viaFlag.server.port, 6000);
      assert.deepEqual(viaFlag.sources.overrides, ['--port']);
    }));

  test('config file is discovered in a parent directory', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 4111\n');
      const nested = path.join(dir, 'a', 'b');
      fs.mkdirSync(nested, { recursive: true });
      assert.equal(findConfigFile(nested), path.join(dir, 'portless.toml'));
      assert.equal(loadConfig({ cwd: nested, env: {} }).server.port, 4111);
    }));

  test('explicit file (option or PORTLESS_CONFIG) wins over discovery and must exist', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 4111\n');
      const other = write(dir, '[server]\nport = 4222\n', 'other.toml');
      assert.equal(loadConfig({ cwd: dir, env: {}, file: other }).server.port, 4222);
      assert.equal(loadConfig({ cwd: dir, env: { PORTLESS_CONFIG: 'other.toml' } }).server.port, 4222);
      assert.match(err(() => loadConfig({ cwd: dir, env: {}, file: path.join(dir, 'missing.toml') })), /not found/);
    }));

  test('invalid values are reported together, with file and line', () =>
    withDir((dir) => {
      const f = write(
        dir,
        '[server]\nport = "nope"\nhost = 5\n[limits]\nmax_connections = 0\n[services.Bad_Name]\ntarget = "x"\n[services.ok]\ntarget = "10.0.0.1:80"\n',
      );
      const m = err(() => loadConfig({ cwd: dir, env: {} }));
      assert.match(m, new RegExp(`${f.replace(/[/\\]/g, '.')}:2: server\\.port must be an integer`));
      assert.match(m, /:3: server\.host must be a string/);
      assert.match(m, /:5: limits\.max_connections must be >= 1/);
      assert.match(m, /:6: service name 'Bad_Name' must be lowercase/);
      assert.match(m, /:9: .*not a loopback address/);
    }));

  test('unknown keys and sections get a suggestion', () =>
    withDir((dir) => {
      write(dir, '[server]\nprot = 1\n[limitz]\nx = 1\n[services.a]\ntarget = "1"\ntargat = "2"\n');
      const m = err(() => loadConfig({ cwd: dir, env: {} }));
      assert.match(m, /unknown key 'prot' in \[server\] \(did you mean 'port'\?\)/);
      assert.match(m, /unknown section \[limitz\] \(did you mean 'limits'\?\)/);
      assert.match(m, /unknown key 'targat' in \[services\.a\] \(did you mean 'target'\?\)/);
    }));

  test('syntax errors name the file and line', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 12.5\n');
      assert.match(err(() => loadConfig({ cwd: dir, env: {} })), /portless\.toml:2: unsupported value/);
    }));

  test('invalid environment overrides name the variable', () =>
    withDir((dir) => {
      assert.match(err(() => loadConfig({ cwd: dir, env: { PORTLESS_PORT: 'abc' } })), /PORTLESS_PORT: expected a non-negative integer/);
      assert.match(err(() => loadConfig({ cwd: dir, env: { PORTLESS_PORT: '70000' } })), /PORTLESS_PORT: .*<= 65535/);
      assert.match(err(() => loadConfig({ cwd: dir, env: { PORTLESS_ALLOW_REMOTE: 'maybe' } })), /PORTLESS_ALLOW_REMOTE: expected true\/false/);
    }));

  test('non-loopback listen address requires explicit confirmation', () =>
    withDir((dir) => {
      assert.match(err(() => loadConfig({ cwd: dir, env: { PORTLESS_HOST: '0.0.0.0' } })), /not a loopback address.*allow_remote/s);
      assert.match(err(() => loadConfig({ cwd: dir, env: {}, overrides: { host: '192.168.1.10' } })), /not a loopback address/);
      const ok = loadConfig({ cwd: dir, env: { PORTLESS_HOST: '0.0.0.0', PORTLESS_ALLOW_REMOTE: 'true' } });
      assert.equal(ok.server.host, '0.0.0.0');
      assert.equal(loadConfig({ cwd: dir, env: { PORTLESS_HOST: '::1' } }).server.host, '::1');
      assert.equal(loadConfig({ cwd: dir, env: { PORTLESS_HOST: 'localhost' } }).server.host, 'localhost');
      assert.match(err(() => loadConfig({ cwd: dir, env: { PORTLESS_HOST: 'evil.com' } })), /IP address or 'localhost'/);
    }));

  test('a service pointing at the proxy itself is rejected (routing loop)', () =>
    withDir((dir) => {
      write(dir, '[server]\nport = 1355\n[services.loop]\ntarget = "127.0.0.1:1355"\n');
      assert.match(err(() => loadConfig({ cwd: dir, env: {} })), /routing loop/);
    }));
});
