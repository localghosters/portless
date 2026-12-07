import fs from 'node:fs';
import path from 'node:path';
import { PortlessError } from '../core/errors.js';
import { isLoopbackHost, parseTarget, validatePort, validateServiceName } from '../core/validate.js';
import { parseToml, TomlError } from './toml.js';
import type { TomlTable, TomlValue } from './toml.js';

export interface StaticService {
  name: string;
  host: string;
  port: number;
}

export interface ResolvedConfig {
  server: { host: string; port: number; allowRemote: boolean };
  /** DNS suffix; only `localhost` is supported in this release. */
  domain: 'localhost';
  limits: { maxConnections: number; maxHeaderBytes: number; headersTimeoutMs: number; upstreamTimeoutMs: number };
  registry: { healthIntervalMs: number; maxServices: number };
  services: StaticService[];
  /** Where each layer came from, for `portless status` and diagnostics. */
  sources: { file?: string; env: string[]; overrides: string[] };
}

export const DEFAULTS = {
  server: { host: '127.0.0.1', port: 1355, allowRemote: false },
  limits: { maxConnections: 1024, maxHeaderBytes: 16384, headersTimeoutMs: 15000, upstreamTimeoutMs: 30000 },
  registry: { healthIntervalMs: 1000, maxServices: 256 },
} as const;

export const CONFIG_FILE_NAME = 'portless.toml';

type Kind = 'string' | 'int' | 'bool';
interface KeySpec {
  kind: Kind;
  min?: number;
  max?: number;
  env?: string;
}

/** Schema of known keys: section -> key -> spec. Unknown keys are errors. */
const SCHEMA: Record<string, Record<string, KeySpec>> = {
  server: {
    host: { kind: 'string', env: 'PORTLESS_HOST' },
    port: { kind: 'int', min: 0, max: 65535, env: 'PORTLESS_PORT' },
    allow_remote: { kind: 'bool', env: 'PORTLESS_ALLOW_REMOTE' },
  },
  limits: {
    max_connections: { kind: 'int', min: 1, max: 100000, env: 'PORTLESS_MAX_CONNECTIONS' },
    max_header_bytes: { kind: 'int', min: 1024, max: 1048576, env: 'PORTLESS_MAX_HEADER_BYTES' },
    headers_timeout_ms: { kind: 'int', min: 100, max: 600000, env: 'PORTLESS_HEADERS_TIMEOUT_MS' },
    upstream_timeout_ms: { kind: 'int', min: 0, max: 3600000, env: 'PORTLESS_UPSTREAM_TIMEOUT_MS' },
  },
  registry: {
    health_interval_ms: { kind: 'int', min: 100, max: 60000, env: 'PORTLESS_HEALTH_INTERVAL_MS' },
    max_services: { kind: 'int', min: 1, max: 4096, env: 'PORTLESS_MAX_SERVICES' },
  },
};

/** Walks up from `cwd` looking for portless.toml. Never leaves the filesystem root. */
export function findConfigFile(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, CONFIG_FILE_NAME);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface LoadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit config file (also settable via PORTLESS_CONFIG). Must exist. */
  file?: string;
  /** Highest-precedence values (command-line flags). */
  overrides?: { host?: string; port?: number };
}

/**
 * Precedence, lowest to highest:
 *   built-in defaults < portless.toml < PORTLESS_* environment variables < command-line flags
 * All problems are collected and reported together.
 */
export function loadConfig(opts: LoadOptions = {}): ResolvedConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const errors: string[] = [];

  const cfg: ResolvedConfig = {
    server: { ...DEFAULTS.server },
    domain: 'localhost',
    limits: { ...DEFAULTS.limits },
    registry: { ...DEFAULTS.registry },
    services: [],
    sources: { env: [], overrides: [] },
  };

  const explicit = opts.file ?? env['PORTLESS_CONFIG'];
  let file: string | undefined;
  if (explicit) {
    file = path.resolve(cwd, explicit);
    if (!fs.existsSync(file)) throw new PortlessError('CONFIG_INVALID', `config file not found: ${file}`);
  } else {
    file = findConfigFile(cwd);
  }

  if (file) {
    cfg.sources.file = file;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new PortlessError('CONFIG_INVALID', `cannot read ${file}: ${(e as Error).message}`);
    }
    applyFile(cfg, text, file, errors);
  }
  applyEnv(cfg, env, errors);
  if (opts.overrides?.host !== undefined) {
    cfg.server.host = opts.overrides.host;
    cfg.sources.overrides.push('--host');
  }
  if (opts.overrides?.port !== undefined) {
    cfg.server.port = opts.overrides.port;
    cfg.sources.overrides.push('--port');
  }
  validateResolved(cfg, errors);

  if (errors.length > 0) {
    throw new PortlessError('CONFIG_INVALID', `invalid configuration:\n${errors.map((e) => '  ' + e).join('\n')}`, { errors });
  }
  return cfg;
}

function applyFile(cfg: ResolvedConfig, text: string, file: string, errors: string[]): void {
  let parsed;
  try {
    parsed = parseToml(text);
  } catch (e) {
    if (e instanceof TomlError) {
      errors.push(`${file}:${e.line}: ${e.message.replace(/^line \d+: /, '')}`);
      return;
    }
    throw e;
  }
  const { data, lines } = parsed;
  const at = (p: string) => `${file}:${lines.get(p) ?? 1}`;

  for (const [section, value] of Object.entries(data)) {
    if (section === 'services') {
      if (!isTable(value)) {
        errors.push(`${at('services')}: 'services' must be a table of [services.<name>] sections`);
        continue;
      }
      for (const [name, svc] of Object.entries(value)) {
        const p = `services.${name}`;
        try {
          validateServiceName(name);
        } catch (e) {
          errors.push(`${at(p)}: ${(e as Error).message}`);
          continue;
        }
        if (!isTable(svc)) {
          errors.push(`${at(p)}: [services.${name}] must be a table with a 'target' key`);
          continue;
        }
        for (const k of Object.keys(svc)) {
          if (k !== 'target') errors.push(`${at(`${p}.${k}`)}: unknown key '${k}' in [services.${name}]${suggest(k, ['target'])}`);
        }
        const target = svc['target'];
        if (typeof target !== 'string') {
          errors.push(`${at(p)}: [services.${name}] requires target = "host:port"`);
          continue;
        }
        try {
          const t = parseTarget(target);
          cfg.services.push({ name, host: t.host, port: t.port });
        } catch (e) {
          errors.push(`${at(`${p}.target`)}: ${(e as Error).message}`);
        }
      }
      continue;
    }
    const spec = SCHEMA[section];
    if (!spec) {
      errors.push(`${at(section)}: unknown section [${section}]${suggest(section, [...Object.keys(SCHEMA), 'services'])}`);
      continue;
    }
    if (!isTable(value)) {
      errors.push(`${at(section)}: '${section}' must be a table`);
      continue;
    }
    for (const [key, v] of Object.entries(value)) {
      const ks = spec[key];
      const p = `${section}.${key}`;
      if (!ks) {
        errors.push(`${at(p)}: unknown key '${key}' in [${section}]${suggest(key, Object.keys(spec))}`);
        continue;
      }
      const checked = checkType(v, ks, `${section}.${key}`);
      if (typeof checked === 'string' && checked.startsWith('\0')) {
        errors.push(`${at(p)}: ${checked.slice(1)}`);
        continue;
      }
      assign(cfg, section, key, checked);
    }
  }
}

function applyEnv(cfg: ResolvedConfig, env: NodeJS.ProcessEnv, errors: string[]): void {
  for (const [section, keys] of Object.entries(SCHEMA)) {
    for (const [key, spec] of Object.entries(keys)) {
      if (!spec.env) continue;
      const raw = env[spec.env];
      if (raw === undefined || raw === '') continue;
      let v: TomlValue;
      if (spec.kind === 'int') {
        if (!/^\d+$/.test(raw)) {
          errors.push(`${spec.env}: expected a non-negative integer, got '${raw.slice(0, 32)}'`);
          continue;
        }
        v = Number(raw);
      } else if (spec.kind === 'bool') {
        if (!/^(true|false|1|0)$/i.test(raw)) {
          errors.push(`${spec.env}: expected true/false, got '${raw.slice(0, 32)}'`);
          continue;
        }
        v = /^(true|1)$/i.test(raw);
      } else v = raw;
      const checked = checkType(v, spec, spec.env);
      if (typeof checked === 'string' && checked.startsWith('\0')) {
        errors.push(`${spec.env}: ${checked.slice(1)}`);
        continue;
      }
      assign(cfg, section, key, checked);
      cfg.sources.env.push(spec.env);
    }
  }
}

function checkType(v: TomlValue, spec: KeySpec, label: string): string | number | boolean {
  if (spec.kind === 'string') return typeof v === 'string' ? v : `\0${label} must be a string`;
  if (spec.kind === 'bool') return typeof v === 'boolean' ? v : `\0${label} must be true or false`;
  if (typeof v !== 'number' || !Number.isInteger(v)) return `\0${label} must be an integer`;
  if (spec.min !== undefined && v < spec.min) return `\0${label} must be >= ${spec.min}`;
  if (spec.max !== undefined && v > spec.max) return `\0${label} must be <= ${spec.max}`;
  return v;
}

function assign(cfg: ResolvedConfig, section: string, key: string, v: string | number | boolean): void {
  const camel = key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  ((cfg as unknown as Record<string, Record<string, unknown>>)[section] as Record<string, unknown>)[camel] = v;
}

function validateResolved(cfg: ResolvedConfig, errors: string[]): void {
  const { host, port, allowRemote } = cfg.server;
  if (!(host === 'localhost' || /^[0-9.]+$/.test(host) || /^[0-9a-fA-F:]+$/.test(host))) {
    errors.push(`server.host '${host.slice(0, 64)}' must be an IP address or 'localhost'`);
  } else if (!isLoopbackHost(host) && !allowRemote) {
    errors.push(
      `server.host '${host}' is not a loopback address. Listening beyond this machine exposes every registered ` +
        `service to the network; set server.allow_remote = true (or PORTLESS_ALLOW_REMOTE=true) to confirm.`,
    );
  }
  try {
    validatePort(port, true, 'CONFIG_INVALID');
  } catch (e) {
    errors.push(`server.port: ${(e as Error).message}`);
  }
  const seen = new Set<string>();
  for (const s of cfg.services) {
    if (seen.has(s.name)) errors.push(`service '${s.name}' is defined twice`);
    seen.add(s.name);
    if (port !== 0 && s.port === port && isLoopbackHost(s.host)) {
      errors.push(`services.${s.name}: target port ${s.port} is the Portless proxy's own port (routing loop)`);
    }
  }
}

function isTable(v: TomlValue | undefined): v is TomlTable {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function suggest(word: string, options: string[]): string {
  let best: string | undefined;
  let bestD = 3;
  for (const o of options) {
    const d = distance(word, o);
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return best ? ` (did you mean '${best}'?)` : '';
}

function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) (dp[0] as number[])[j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      (dp[i] as number[])[j] = Math.min(
        (dp[i - 1] as number[])[j]! + 1,
        (dp[i] as number[])[j - 1]! + 1,
        (dp[i - 1] as number[])[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return (dp[a.length] as number[])[b.length]!;
}
