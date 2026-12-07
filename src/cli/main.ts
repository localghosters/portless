#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { PortlessError, errorMessage } from '../core/errors.js';
import { loadConfig } from '../config/config.js';
import { VERSION } from '../version.js';
import { runDaemon } from '../daemon/main.js';
import { connect, ensureDaemon, startDaemonDetached } from './client.js';
import { runDoctor } from './doctor.js';
import { runService } from './runner.js';
import { banner, c, err, formatDuration, out, statusColor, table } from './output.js';

class UsageError extends Error {}

const HELP = `portless ${VERSION}
Name-based routing for local development services.

Usage:
  portless start [--port <n>] [--host <addr>] [--config <file>] [--foreground]
  portless run <name> [--port <n>] [--force] -- <command> [args...]
  portless register <name> <target> [--force]
  portless list [--json]
  portless inspect <name> [--json]
  portless stop <name> [--force]
  portless stop --all [--force]
  portless status [--json]
  portless shutdown
  portless doctor [--print-hosts]
  portless help | version

In <command>, the token {port} is replaced with the assigned port. The command
also receives PORT, HOST, PORTLESS_NAME and PORTLESS_URL in its environment.

Environment: PORTLESS_HOME, PORTLESS_CONFIG, PORTLESS_HOST, PORTLESS_PORT, ...
Docs: https://github.com/LocalGhosters/portless
`;

type Parsed = { values: Record<string, string | boolean | undefined>; positionals: string[] };

function parse(argv: string[], options: Record<string, { type: 'string' | 'boolean' }>): Parsed {
  try {
    const r = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    return { values: r.values as Parsed['values'], positionals: r.positionals };
  } catch (e) {
    throw new UsageError((e as Error).message.replace(/\. To specify.*$/, ''));
  }
}

function portArg(v: unknown, flag: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d+$/.test(v) || Number(v) > 65535) throw new UsageError(`${flag} must be an integer between 0 and 65535`);
  return Number(v);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      out(HELP);
      return cmd === undefined ? 2 : 0;
    case 'version':
    case '--version':
    case '-v':
      out(VERSION);
      return 0;
    case 'start': return cmdStart(rest);
    case 'shutdown': return cmdShutdown();
    case 'run': return cmdRun(rest);
    case 'register': return cmdRegister(rest);
    case 'list': case 'ls': return cmdList(rest);
    case 'inspect': return cmdInspect(rest);
    case 'stop': return cmdStop(rest);
    case 'status': return cmdStatus(rest);
    case 'doctor': return cmdDoctor(rest);
    default:
      throw new UsageError(`unknown command '${String(cmd).slice(0, 32)}'. Run 'portless help'.`);
  }
}

async function cmdStart(argv: string[]): Promise<number> {
  const { values } = parse(argv, { port: { type: 'string' }, host: { type: 'string' }, config: { type: 'string' }, foreground: { type: 'boolean' } });
  const port = portArg(values['port'], '--port');
  const host = values['host'] as string | undefined;
  const configFile = values['config'] as string | undefined;
  // Validate configuration up front so mistakes are reported in the terminal, not a log file.
  loadConfig({ ...(configFile ? { file: configFile } : {}), overrides: { ...(host !== undefined ? { host } : {}), ...(port !== undefined ? { port } : {}) } });

  if (values['foreground']) {
    return runDaemon([...(configFile ? ['--config', path.resolve(configFile)] : []), ...(host !== undefined ? ['--host', host] : []), ...(port !== undefined ? ['--port', String(port)] : [])]);
  }
  const d = connect();
  if (await d.ping()) {
    const st = await d.call('status');
    out(`Portless daemon is already running (pid ${st.pid}) on http://${st.proxy.host}:${st.proxy.port}`);
    return 0;
  }
  await startDaemonDetached(d, { ...(port !== undefined ? { port } : {}), ...(host !== undefined ? { host } : {}), ...(configFile ? { config: configFile } : {}) });
  const st = await d.call('status');
  out(
    banner([
      ['Daemon', `running (pid ${st.pid})`],
      ['Proxy', `http://${st.proxy.host}:${st.proxy.port}`],
      ['Config', st.config.file ?? 'defaults'],
      ['Logs', d.paths.log],
    ]),
  );
  return 0;
}

async function cmdShutdown(): Promise<number> {
  const d = connect();
  if (!(await d.ping())) {
    out('Portless daemon is not running.');
    return 0;
  }
  await d.call('shutdown');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!(await d.ping())) {
      out('Portless daemon stopped.');
      return 0;
    }
    await sleep(100);
  }
  throw new PortlessError('TIMEOUT', 'the daemon did not stop within 8 seconds');
}

async function cmdRun(argv: string[]): Promise<number> {
  const split = argv.indexOf('--');
  const head = split < 0 ? argv : argv.slice(0, split);
  const command = split < 0 ? [] : argv.slice(split + 1);
  const { values, positionals } = parse(head, { port: { type: 'string' }, force: { type: 'boolean' } });
  if (positionals.length !== 1) throw new UsageError('usage: portless run <name> [--port <n>] [--force] -- <command> [args...]');
  if (command.length === 0) throw new UsageError("missing command: put it after '--', e.g. portless run frontend -- npm run dev");
  const port = portArg(values['port'], '--port');
  const d = connect();
  await ensureDaemon(d, (s) => err(c.dim(s)));
  return runService(d, { name: positionals[0] as string, command, ...(port !== undefined ? { port } : {}), force: values['force'] === true });
}

async function cmdRegister(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, { force: { type: 'boolean' } });
  if (positionals.length !== 2) throw new UsageError('usage: portless register <name> <host:port | port> [--force]');
  const d = connect();
  await ensureDaemon(d, (s) => err(c.dim(s)));
  const svc = await d.call('register', { name: positionals[0], target: positionals[1], source: 'register', replace: values['force'] === true });
  out(banner([['Service', svc.name], ['Target', `http://${svc.host}:${svc.port}`], ['URL', c.cyan(svc.url)], ['Status', svc.status]]));
  return 0;
}

interface View {
  id: string; name: string; host: string; port: number; status: string; url: string; uptimeMs: number; source: string;
  registeredAt: number; lastSeenAt: number; ttlMs: number | null; stopRequested: boolean; metadata: Record<string, string>;
  owner?: { runnerPid: number; command: string[]; cwd: string };
}

async function cmdList(argv: string[]): Promise<number> {
  const { values } = parse(argv, { json: { type: 'boolean' } });
  const d = connect();
  const { services } = await d.call<{ services: View[] }>('list');
  if (values['json']) {
    out(JSON.stringify(services, null, 2));
    return 0;
  }
  if (services.length === 0) {
    out('No services registered. Start one with: portless run <name> -- <command>');
    return 0;
  }
  out(
    table(
      ['NAME', 'URL', 'TARGET', 'STATUS', 'UPTIME'],
      services.map((s) => [{ text: s.name }, { text: s.url }, { text: `${s.host}:${s.port}` }, { text: s.status, render: statusColor(s.status) }, { text: formatDuration(s.uptimeMs) }]),
    ),
  );
  return 0;
}

async function cmdInspect(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, { json: { type: 'boolean' } });
  if (positionals.length !== 1) throw new UsageError('usage: portless inspect <name> [--json]');
  const s = await connect().call<View>('inspect', { ref: positionals[0] });
  if (values['json']) {
    out(JSON.stringify(s, null, 2));
    return 0;
  }
  const ago = (t: number) => `${formatDuration(Date.now() - t)} ago`;
  const rows: Array<[string, string]> = [
    ['Name', s.name], ['ID', s.id], ['URL', s.url], ['Target', `http://${s.host}:${s.port}`], ['Status', statusColor(s.status)],
    ['Source', s.source], ['Registered', `${new Date(s.registeredAt).toISOString()} (${formatDuration(s.uptimeMs)} ago)`],
    ['Last seen', ago(s.lastSeenAt)], ['Heartbeat TTL', s.ttlMs === null ? 'none (never expires)' : `${s.ttlMs}ms`],
  ];
  if (s.owner) rows.push(['Runner PID', String(s.owner.runnerPid)], ['Command', s.owner.command.join(' ')], ['Directory', s.owner.cwd]);
  if (s.stopRequested) rows.push(['Stop', 'requested']);
  for (const [k, v] of Object.entries(s.metadata)) rows.push([`meta.${k}`, v]);
  const w = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) out(`${c.bold(k.padEnd(w))}  ${v}`);
  return 0;
}

async function cmdStop(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, { all: { type: 'boolean' }, force: { type: 'boolean' } });
  const all = values['all'] === true;
  if (all === (positionals.length > 0) || positionals.length > 1) throw new UsageError('usage: portless stop <name> [--force]  |  portless stop --all [--force]');
  const force = values['force'] === true;
  const d = connect();
  type R = { name: string; stopping: boolean };
  const results: R[] = all ? (await d.call<{ results: R[] }>('stopAll', { force })).results : [await d.call<R>('stop', { ref: positionals[0], force })];
  if (results.length === 0) out('No services were registered.');
  let failed = 0;
  for (const r of results) {
    if (!r.stopping) {
      out(`Stopped ${r.name}`);
      continue;
    }
    const gone = await waitGone(d, r.name, 10_000);
    if (gone) out(`Stopped ${r.name}`);
    else {
      failed++;
      err(`${r.name}: its 'portless run' process did not exit within 10s. Use 'portless stop ${r.name} --force' to remove the registration anyway.`);
    }
  }
  return failed ? 1 : 0;
}

async function waitGone(d: ReturnType<typeof connect>, name: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      await d.call('inspect', { ref: name });
    } catch (e) {
      if (e instanceof PortlessError && e.code === 'NOT_FOUND') return true;
      throw e;
    }
    await sleep(150);
  }
  return false;
}

async function cmdStatus(argv: string[]): Promise<number> {
  const { values } = parse(argv, { json: { type: 'boolean' } });
  const d = connect();
  let st;
  try {
    st = await d.call('status');
  } catch (e) {
    if (e instanceof PortlessError && e.code === 'DAEMON_NOT_RUNNING') {
      if (values['json']) out(JSON.stringify({ running: false }));
      else out(`Daemon: ${c.red('not running')}\nStart it with: portless start`);
      return 1;
    }
    throw e;
  }
  if (values['json']) {
    out(JSON.stringify({ running: true, ...st }, null, 2));
    return 0;
  }
  const by = Object.entries(st.services.byStatus as Record<string, number>).map(([k, v]) => `${v} ${k}`).join(', ');
  out(
    banner([
      ['Daemon', `${c.green('running')} (pid ${st.pid}, up ${formatDuration(st.uptimeMs)}, v${st.version})`],
      ['Proxy', `http://${st.proxy.host}:${st.proxy.port}  (*.${st.proxy.domain})`],
      ['Services', `${st.services.total}${by ? ` (${by})` : ''}`],
      ['Requests', `${st.proxy.stats.requests} total, ${st.proxy.stats.active} active, ${st.proxy.stats.upgrades} upgrades, ${st.proxy.stats.proxyErrors} proxy errors`],
      ['Config', st.config.file ?? 'defaults'],
      ['Control', st.controlAddress],
      ['Node', `${st.node} on ${st.platform}`],
    ]),
  );
  for (const w of st.warnings as string[]) err(c.yellow(`warning: ${w}`));
  return 0;
}

async function cmdDoctor(argv: string[]): Promise<number> {
  const { values } = parse(argv, { 'print-hosts': { type: 'boolean' } });
  const d = connect();
  if (values['print-hosts']) {
    let names: string[] = [];
    try {
      names = (await d.call<{ services: View[] }>('list')).services.map((s) => s.name);
    } catch {
      names = loadConfig().services.map((s) => s.name);
    }
    out('# Optional: add these lines to your hosts file if your system resolver does not resolve *.localhost.');
    out('# Linux/macOS: /etc/hosts   Windows: C:\\Windows\\System32\\drivers\\etc\\hosts   (administrator rights needed)');
    out('# Portless never modifies this file. Hosts files do not support wildcards, so each service needs a line.');
    for (const n of names) out(`127.0.0.1 ${n}.localhost`);
    if (names.length === 0) out('# (no services are registered or configured yet)');
    return 0;
  }
  const checks = await runDoctor(d);
  const icon = { ok: c.green('ok  '), warn: c.yellow('warn'), fail: c.red('FAIL') };
  for (const k of checks) {
    out(`[${icon[k.level]}] ${k.name}: ${k.message}`);
    if (k.hint && k.level !== 'ok') out(`       ${c.dim(k.hint)}`);
  }
  const fails = checks.filter((k) => k.level === 'fail').length;
  const warns = checks.filter((k) => k.level === 'warn').length;
  out(`\n${fails} problem(s), ${warns} warning(s).`);
  return fails > 0 ? 1 : 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof UsageError) {
      err(`portless: ${e.message}`);
      process.exit(2);
    }
    if (e instanceof PortlessError) {
      err(`portless: ${e.message}`);
      if (e.code === 'DAEMON_NOT_RUNNING') err(c.dim('hint: run `portless start`'));
      process.exit(1);
    }
    err(`portless: unexpected error: ${errorMessage(e)}`);
    process.exit(1);
  },
);
