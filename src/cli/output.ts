const useColor = (): boolean => Boolean(process.stdout.isTTY) && !process.env['NO_COLOR'] && process.env['TERM'] !== 'dumb';
const wrap = (code: number) => (s: string) => (useColor() ? `\u001b[${code}m${s}\u001b[0m` : s);
export const c = { bold: wrap(1), dim: wrap(2), red: wrap(31), green: wrap(32), yellow: wrap(33), cyan: wrap(36) };

export function statusColor(status: string): string {
  switch (status) {
    case 'running': return c.green(status);
    case 'starting': return c.yellow(status);
    case 'stopping': return c.yellow(status);
    default: return c.red(status);
  }
}

/** Left-aligned table; widths are computed from visible (uncoloured) text. */
export function table(headers: string[], rows: Array<Array<{ text: string; render?: string }>>): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.text.length ?? 0)));
  const line = (cells: string[], texts: string[]) => cells.map((cell, i) => cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - (texts[i] ?? '').length))).join('  ').trimEnd();
  const out = [line(headers.map((h) => c.bold(h)), headers)];
  for (const r of rows) out.push(line(r.map((x) => x.render ?? x.text), r.map((x) => x.text)));
  return out.join('\n');
}

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function banner(rows: Array<[string, string]>): string {
  const rule = '--------------------------------';
  const w = Math.max(...rows.map(([k]) => k.length)) + 1;
  return [c.bold('Portless'), rule, ...rows.map(([k, v]) => `${(k + ':').padEnd(w + 1)} ${v}`), rule].join('\n');
}

export const out = (s = '') => void process.stdout.write(s + '\n');
export const err = (s = '') => void process.stderr.write(s + '\n');
