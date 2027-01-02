/** A small, strict TOML reader. Numbers, dates and times are kept as their original text. */
export type TomlValue = string | boolean | TomlValue[] | TomlTable;
export type TomlTable = { [key: string]: TomlValue };

const MAX_DEPTH = 50;
const BARE = /[A-Za-z0-9_-]+/y;
const SCALAR = /[+-]?(?:inf|nan|[0-9][0-9A-Za-z_+.:-]*(?: [0-9]{2}:[0-9A-Za-z_+.:-]*)?)/y;
const LINE_CONTINUATION = /\\[ \t]*\r?\n[ \t\r\n]*/y;
const SIMPLE_ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\u001b', '"': '"', '\\': '\\' };
const HEX_LENGTHS: Record<string, number> = { x: 2, u: 4, U: 8 };

const newTable = (): TomlTable => Object.create(null) as TomlTable;
const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && !Array.isArray(v);

export function parseToml(text: string): TomlTable {
  let pos = text.startsWith('\uFEFF') ? 1 : 0;
  const root = newTable();
  const headed = new WeakSet<TomlTable>();
  let current = root;

  const fail = (message: string, at = pos): never => {
    let line = 1;
    for (let i = 0; i < at; i++) if (text.charCodeAt(i) === 10) line++;
    throw new Error(`line ${line}: ${message}`);
  };
  const match = (re: RegExp): string | undefined => {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (m) pos += m[0].length;
    return m?.[0];
  };
  const skipSpaces = (): void => {
    while (text[pos] === ' ' || text[pos] === '\t') pos++;
  };
  const skipComment = (): void => {
    if (text[pos] === '#') while (pos < text.length && text[pos] !== '\n') pos++;
  };
  const skipBlank = (): void => {
    for (let start = -1; start !== pos; ) {
      start = pos;
      skipSpaces();
      skipComment();
      if (text[pos] === '\n') pos++;
      else if (text.startsWith('\r\n', pos)) pos += 2;
    }
  };
  const atLineEnd = (): boolean => pos >= text.length || text[pos] === '\n' || text[pos] === '#' || text.startsWith('\r\n', pos);
  const endLine = (what: string): void => {
    skipSpaces();
    skipComment();
    if (!atLineEnd()) fail(`unexpected text after ${what}`);
    pos += text[pos] === '\r' ? 2 : 1;
  };

  const escape = (): string => {
    const c = text[pos + 1] ?? '';
    if (c in SIMPLE_ESCAPES) return (pos += 2), SIMPLE_ESCAPES[c] as string;
    const n = HEX_LENGTHS[c];
    const hex = n === undefined ? '' : text.slice(pos + 2, pos + 2 + n);
    const code = n !== undefined && hex.length === n && /^[0-9A-Fa-f]+$/.test(hex) ? parseInt(hex, 16) : -1;
    if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('unknown escape');
    pos += 2 + (n as number);
    return String.fromCodePoint(code);
  };
  const string = (quote: string): string => {
    const multi = text.startsWith(quote.repeat(3), pos);
    pos += multi ? 3 : 1;
    if (multi && text[pos] === '\n') pos++;
    else if (multi && text.startsWith('\r\n', pos)) pos += 2;
    let out = '';
    for (;;) {
      const c = text[pos];
      if (c === undefined || (!multi && (c === '\n' || c === '\r'))) return fail('string is not closed');
      if (c === quote) {
        let n = 1;
        while (text[pos + n] === quote) n++;
        if (!multi) return pos++, out;
        if (n >= 3) {
          if (n > 5) fail('too many quotes');
          pos += n;
          return out + quote.repeat(n - 3);
        }
        out += quote.repeat(n);
        pos += n;
      } else if (c === '\\' && quote === '"') {
        if (!multi || match(LINE_CONTINUATION) === undefined) out += escape();
      } else if (c === '\r' && text[pos + 1] === '\n') {
        out += '\n';
        pos += 2;
      } else {
        out += c;
        pos++;
      }
    }
  };

  const key = (): string[] => {
    const parts: string[] = [];
    do {
      skipSpaces();
      const c = text[pos];
      const part = c === '"' || c === "'" ? (text.startsWith(c.repeat(3), pos) ? undefined : string(c)) : match(BARE);
      if (part === undefined) fail('missing key');
      parts.push(part as string);
      if (parts.length > MAX_DEPTH) fail('dotted key has too many parts');
      skipSpaces();
    } while (text[pos] === '.' && ++pos);
    return parts;
  };
  const descend = (table: TomlTable, part: string, at: number): TomlTable => {
    let next = table[part];
    if (next === undefined) table[part] = next = newTable();
    if (Array.isArray(next)) next = next[next.length - 1];
    if (!isTable(next)) return fail(`key '${part}' is not a table`, at);
    return next;
  };
  const assign = (table: TomlTable, parts: string[], value: TomlValue, at: number): void => {
    const target = parts.slice(0, -1).reduce((t, p) => descend(t, p, at), table);
    const last = parts[parts.length - 1] as string;
    if (Object.hasOwn(target, last)) fail(`key '${last}' is set twice`, at);
    target[last] = value;
  };

  const value = (depth: number): TomlValue => {
    const c = text[pos];
    if (c === '"' || c === "'") return string(c);
    if (c === '[' || c === '{') {
      if (depth >= MAX_DEPTH) fail('nesting is too deep');
      pos++;
      return c === '[' ? list(depth + 1) : inlineTable(depth + 1);
    }
    if (text.startsWith('true', pos) || text.startsWith('false', pos)) return match(/true|false/y) === 'true';
    if (atLineEnd()) fail('missing value');
    return match(SCALAR) ?? fail('unknown value');
  };
  const list = (depth: number): TomlValue[] => {
    const items: TomlValue[] = [];
    for (skipBlank(); text[pos] !== ']'; skipBlank()) {
      items.push(value(depth));
      skipBlank();
      if (text[pos] === ']') break;
      if (text[pos] !== ',') fail("expected ',' or ']' in list");
      pos++;
    }
    pos++;
    return items;
  };
  const keyValue = (table: TomlTable, depth: number): void => {
    const at = pos;
    const parts = key();
    if (text[pos] !== '=') fail("expected '=' after key");
    pos++;
    skipSpaces();
    assign(table, parts, value(depth), at);
  };
  const inlineTable = (depth: number): TomlTable => {
    const table = newTable();
    for (skipBlank(); text[pos] !== '}'; skipBlank()) {
      keyValue(table, depth);
      skipBlank();
      if (text[pos] === '}') break;
      if (text[pos] !== ',') fail("expected ',' or '}' in inline table");
      pos++;
    }
    pos++;
    return table;
  };

  const header = (): void => {
    const at = pos;
    const isArray = text.startsWith('[[', pos);
    pos += isArray ? 2 : 1;
    const parts = key();
    if (!text.startsWith(isArray ? ']]' : ']', pos)) fail('table name is not closed');
    pos += isArray ? 2 : 1;
    const parent = parts.slice(0, -1).reduce((t, p) => descend(t, p, at), root);
    const last = parts[parts.length - 1] as string;
    const existing = parent[last];
    if (isArray) {
      current = newTable();
      if (existing === undefined) parent[last] = [current];
      else if (Array.isArray(existing)) existing.push(current);
      else fail(`key '${last}' is not a list of tables`, at);
      return;
    }
    if (existing !== undefined && (!isTable(existing) || headed.has(existing))) fail(`table '${last}' is given twice`, at);
    current = (existing as TomlTable | undefined) ?? (parent[last] = newTable());
    headed.add(current);
  };

  while (pos < text.length) {
    skipSpaces();
    if (atLineEnd()) endLine('comment');
    else if (text[pos] === '[') header(), endLine('table name');
    else keyValue(current, 0), endLine('value');
  }
  return root;
}
