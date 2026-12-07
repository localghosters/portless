/**
 * A deliberately small TOML parser (Node has none built in and Portless avoids
 * runtime dependencies). Supported:
 *   - comments, bare and quoted keys, dotted keys, [table] and [a.b] headers
 *   - basic "strings" (with escapes), 'literal strings', integers, booleans
 *   - single- and multi-line arrays of the above
 * Anything else (floats, dates, inline tables, [[arrays of tables]], multi-line
 * strings) is rejected with a line-numbered error rather than misparsed.
 */
export class TomlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
    this.name = 'TomlError';
  }
}

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export interface TomlResult {
  data: TomlTable;
  /** dotted path -> 1-based line where the key or table was defined */
  lines: Map<string, number>;
}

const newTable = (): TomlTable => Object.create(null) as TomlTable;

export function parseToml(src: string): TomlResult {
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  return new Parser(src).parse();
}

class Parser {
  private i = 0;
  private line = 1;
  private readonly root = newTable();
  private readonly lines = new Map<string, number>();
  private readonly explicitTables = new Set<string>();

  constructor(private readonly s: string) {}

  parse(): TomlResult {
    let table = this.root;
    let tablePath: string[] = [];
    for (;;) {
      this.skipBlank();
      if (this.eof()) break;
      if (this.peek() === '[') {
        if (this.s[this.i + 1] === '[') throw this.err('arrays of tables ([[...]]) are not supported');
        const headerLine = this.line;
        this.i++;
        tablePath = this.parseKeyPath();
        this.skipSpaces();
        if (this.peek() !== ']') throw this.err("expected ']' after table name");
        this.i++;
        this.endOfLine();
        const dotted = tablePath.join('.');
        if (this.explicitTables.has(dotted)) throw new TomlError(`table [${dotted}] is defined more than once`, headerLine);
        this.explicitTables.add(dotted);
        if (!this.lines.has(dotted)) this.lines.set(dotted, headerLine);
        table = this.descend(this.root, tablePath);
      } else {
        const keyLine = this.line;
        const keyPath = this.parseKeyPath();
        this.skipSpaces();
        if (this.peek() !== '=') throw this.err("expected '=' after key");
        this.i++;
        this.skipSpaces();
        const value = this.parseValue();
        this.endOfLine();
        const parent = this.descend(table, keyPath.slice(0, -1));
        const last = keyPath[keyPath.length - 1] as string;
        if (last in parent) throw new TomlError(`duplicate key '${[...tablePath, ...keyPath].join('.')}'`, keyLine);
        parent[last] = value;
        this.lines.set([...tablePath, ...keyPath].join('.'), keyLine);
      }
    }
    return { data: this.root, lines: this.lines };
  }

  private descend(from: TomlTable, path: string[]): TomlTable {
    let cur = from;
    for (const part of path) {
      const next = cur[part];
      if (next === undefined) {
        const t = newTable();
        cur[part] = t;
        cur = t;
      } else if (typeof next === 'object' && !Array.isArray(next)) {
        cur = next;
      } else {
        throw this.err(`'${path.join('.')}' conflicts with an existing non-table value`);
      }
    }
    return cur;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skipSpaces();
      parts.push(this.parseKey());
      this.skipSpaces();
      if (this.peek() === '.') {
        this.i++;
        continue;
      }
      return parts;
    }
  }

  private parseKey(): string {
    const c = this.peek();
    if (c === '"') return this.parseBasicString();
    if (c === "'") return this.parseLiteralString();
    const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i, this.i + 256));
    if (!m) throw this.err(c === undefined ? 'unexpected end of file' : `unexpected character '${printable(c)}', expected a key`);
    this.i += m[0].length;
    return m[0];
  }

  private parseValue(): TomlValue {
    const c = this.peek();
    if (c === '"') {
      if (this.s.startsWith('"""', this.i)) throw this.err('multi-line strings are not supported');
      return this.parseBasicString();
    }
    if (c === "'") {
      if (this.s.startsWith("'''", this.i)) throw this.err('multi-line strings are not supported');
      return this.parseLiteralString();
    }
    if (c === '[') return this.parseArray();
    if (c === '{') throw this.err('inline tables are not supported; use a [table] section');
    const m = /^[^\s,\]#]+/.exec(this.s.slice(this.i, this.i + 64));
    if (!m) throw this.err('missing value');
    const tok = m[0];
    this.i += tok.length;
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (/^[+-]?\d[\d_]*$/.test(tok)) {
      if (/__|_$|^[+-]?0\d/.test(tok)) throw this.err(`invalid integer '${tok}'`);
      const n = Number(tok.replace(/_/g, ''));
      if (!Number.isSafeInteger(n)) throw this.err(`integer '${tok}' is out of range`);
      return n;
    }
    if (/^[+-]?(\d|inf|nan)/.test(tok)) throw this.err(`unsupported value '${tok}' (floats, dates and times are not supported)`);
    throw this.err(`invalid value '${tok.slice(0, 32)}' (strings must be quoted)`);
  }

  private parseArray(): TomlValue[] {
    this.i++; // [
    const out: TomlValue[] = [];
    for (;;) {
      this.skipBlank();
      if (this.eof()) throw this.err('unterminated array');
      if (this.peek() === ']') {
        this.i++;
        return out;
      }
      out.push(this.parseValue());
      this.skipBlank();
      if (this.eof()) throw this.err('unterminated array');
      if (this.peek() === ',') {
        this.i++;
        continue;
      }
      if (this.peek() === ']') {
        this.i++;
        return out;
      }
      throw this.err("expected ',' or ']' in array");
    }
  }

  private parseBasicString(): string {
    this.i++; // opening quote
    let out = '';
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined || c === '\n') throw this.err('unterminated string');
      this.i++;
      if (c === '"') return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      switch (e) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case 'u': {
          const hex = this.s.slice(this.i, this.i + 4);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw this.err('invalid \\u escape');
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 4;
          break;
        }
        default:
          throw this.err(`invalid escape '\\${printable(e ?? '')}'`);
      }
    }
  }

  private parseLiteralString(): string {
    this.i++;
    const end = this.s.indexOf("'", this.i);
    const nl = this.s.indexOf('\n', this.i);
    if (end < 0 || (nl >= 0 && nl < end)) throw this.err('unterminated string');
    const v = this.s.slice(this.i, end);
    this.i = end + 1;
    return v;
  }

  private endOfLine(): void {
    this.skipSpaces();
    if (this.peek() === '#') this.skipComment();
    const c = this.peek();
    if (c === undefined) return;
    if (c === '\r' && this.s[this.i + 1] === '\n') this.i++;
    if (this.peek() !== '\n') throw this.err(`unexpected '${printable(this.peek() ?? '')}' after value`);
    this.i++;
    this.line++;
  }

  private skipBlank(): void {
    for (;;) {
      const c = this.peek();
      if (c === ' ' || c === '\t' || c === '\r') this.i++;
      else if (c === '\n') {
        this.i++;
        this.line++;
      } else if (c === '#') this.skipComment();
      else return;
    }
  }

  private skipSpaces(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.i++;
  }

  private skipComment(): void {
    while (!this.eof() && this.peek() !== '\n') this.i++;
  }

  private peek(): string | undefined {
    return this.s[this.i];
  }

  private eof(): boolean {
    return this.i >= this.s.length;
  }

  private err(msg: string): TomlError {
    return new TomlError(msg, this.line);
  }
}

function printable(c: string): string {
  return c.replace(/[^\x20-\x7e]/g, '?');
}
