// The console's Format, for PostgreSQL only: sql-formatter's layout, with
// any part that fits on one line joined onto one line, so a short
// statement or clause is not exploded into one line per column. Format
// only changes line breaks and indentation: it reshapes whitespace that is
// already between two pieces of the SQL (into one space, or a line break
// and indentation), and never adds a gap, removes one or changes any other
// character. So `x=-1`, `count (a)` and `a*-1` stay as typed, and no
// letter changes case.
// Strings, quoted names, comments and dollar-quoted bodies stay byte for
// byte. Before the editor text is replaced, a check that does not depend on
// the formatter makes sure of this; where it fails, or where the SQL holds
// something the reader below is not sure of, the SQL stays as it is.
// MySQL is left out: it names a column it is not given a name for by the
// exact text of its expression, whitespace and all, so a new line break
// inside a select list can rename a column.
import { format } from 'sql-formatter';
import type { Engine } from '../api/types';

/** What the engine reads, apart from whitespace: one character of code, or
 * a whole string, quoted name, dollar-quoted body or comment. */
type Item = {
  text: string;
  kind: 'char' | 'literal' | 'comment' | 'line-comment';
  start: number;
  /** A PostgreSQL string read with backslash escapes (E'…'). */
  escapes?: boolean;
};

const SPACE = /[ \t\n\r\f\v]/;
/** Name characters (both engines read any character from U+0080 on, a
 * no-break space too, as part of a name). */
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;
const LEFT_AS_IS = 'Formatting would change this SQL.';

/** Where the quoted text starting at `i` ends, past its closing quote. */
function quoted(text: string, i: number, backslash: boolean): number {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j++) {
    if (backslash && text[j] === '\\') j++;
    else if (text[j] === quote) {
      // A doubled quote is the quote itself.
      if (text[j + 1] !== quote) return j + 1;
      j++;
    }
  }
  throw new Error('This SQL has an unclosed quote.');
}

/** Where the block comment starting at `i` ends, or -1 when it does not. */
function commentEnd(text: string, i: number, engine: Engine): number {
  // PostgreSQL nests block comments; MySQL does not.
  let depth = 1,
    j = i + 2;
  while (depth > 0) {
    if (j >= text.length) return -1;
    if (text.startsWith('*/', j)) {
      depth--;
      j += 2;
    } else if (engine === 'postgres' && text.startsWith('/*', j)) {
      depth++;
      j += 2;
    } else j++;
  }
  return j;
}

/** Whether the PostgreSQL string starting at `i` continues an E'' string:
 * one that follows it across whitespace with a line break (and line
 * comments) is read with the same escapes. */
function continuesEscapes(items: Item[], text: string, i: number): boolean {
  let k = items.length - 1;
  while (k >= 0 && items[k]?.kind === 'line-comment') k--;
  const string = items[k];
  // Only whitespace and line comments lie between: any other piece would
  // be an item after the string.
  return (
    !!string?.escapes &&
    text.slice(string.start + string.text.length, i).includes('\n')
  );
}

/** Reads `text` as `engine` does into items, in order. */
function read(text: string, engine: Engine): Item[] {
  const items: Item[] = [];
  let i = 0;
  const push = (end: number, kind: Item['kind'], escapes?: boolean) => {
    items.push({ text: text.slice(i, end), kind, start: i, escapes });
    i = end;
  };
  while (i < text.length) {
    const c = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (SPACE.test(c)) {
      i++;
      continue;
    }
    // MySQL starts a `--` comment only before whitespace or a control
    // character: `5 --1` is five minus minus one.
    const dashes =
      c === '-' &&
      next === '-' &&
      (engine === 'postgres' || (text.charCodeAt(i + 2) || 0) <= 32);
    if (dashes || (c === '#' && engine === 'mysql')) {
      const line = text.indexOf('\n', i);
      // Spaces at the end of the line are not part of the comment.
      const end = (line < 0 ? text : text.slice(0, line)).trimEnd().length;
      push(end, 'line-comment');
      continue;
    }
    if (c === '/' && next === '*') {
      const end = commentEnd(text, i, engine);
      if (end < 0) throw new Error('This SQL has an unclosed comment.');
      push(end, 'comment');
      continue;
    }
    // A dollar quote starts a token: `a$b$` is one name, `$1` a parameter.
    const dollar =
      engine === 'postgres' && c === '$' && !WORD.test(text[i - 1] ?? '')
        ? /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(
            text.slice(i),
          )
        : null;
    if (dollar) {
      const end = text.indexOf(dollar[0], i + dollar[0].length);
      if (end < 0) throw new Error('This SQL has an unclosed dollar quote.');
      push(end + dollar[0].length, 'literal');
      continue;
    }
    if (c === "'" || c === '"' || (c === '`' && engine === 'mysql')) {
      // MySQL escapes with a backslash in strings; PostgreSQL only in E''
      // and in a string that continues one.
      const escapes =
        engine === 'postgres' &&
        c === "'" &&
        ((/[eE]/.test(text[i - 1] ?? '') && !WORD.test(text[i - 2] ?? '')) ||
          continuesEscapes(items, text, i));
      const backslash = engine === 'mysql' ? c !== '`' : escapes;
      push(quoted(text, i, backslash), 'literal', escapes || undefined);
      continue;
    }
    push(i + 1, 'char');
  }
  return items;
}

/** Characters whose reading the reader above is not sure of: control
 * characters (DEL; a vertical tab, form feed or lone carriage return
 * between pieces). */
function unsure(sql: string): string | undefined {
  for (let i = 0; i < sql.length; i++) {
    const code = sql.charCodeAt(i);
    // A tab, a line break, and a carriage return before a line break are
    // read as whitespace alike by both engines.
    const plain =
      code === 9 || code === 10 || (code === 13 && sql[i + 1] === '\n');
    if ((code < 32 && !plain) || code === 127)
      return 'Format leaves SQL with a control character in it as it is.';
  }
}

/** The whitespace between items k and k + 1 of `text`. */
const gapsOf = (text: string, items: Item[]) =>
  items.slice(0, -1).map((item, k) => {
    const end = item.start + item.text.length;
    return text.slice(end, (items[k + 1] as Item).start);
  });

/** Whether the line break of the gap after item `k` must stay as typed:
 * after a line comment (it ends there), and between two strings, which
 * PostgreSQL joins across a line break only. */
function lineBreakKept(items: Item[], k: number): 'always' | 'as typed' | '' {
  const before = items[k] as Item,
    after = items[k + 1] as Item;
  if (before.kind === 'line-comment') return 'always';
  if (
    before.kind === 'literal' &&
    (after.kind === 'literal' || after.kind === 'line-comment')
  )
    return 'as typed';
  return '';
}

/** Where the run of `what` (one character) that ends `text` starts, at
 * `from` or later. It walks back from the end: a regular expression like
 * `/ *$/` tries again from each space of a long run that is not at the end,
 * which can freeze the tab for seconds. */
function endRun(text: string, what: RegExp, from = 0): number {
  let start = text.length;
  while (start > from && what.test(text[start - 1] ?? '')) start--;
  return start;
}

/** One gap as Format writes it: none where none was typed; else one space,
 * or line breaks (at most a blank line) and the layout's indentation. */
function shaped(typed: string, written: string, kept: string): string {
  if (!typed) return '';
  const lines = Math.min(written.split('\n').length - 1, 2);
  const indent = written.slice(endRun(written, / /));
  const broken = lines ? '\n'.repeat(lines) + indent : '';
  if (kept === 'always' || (kept === 'as typed' && typed.includes('\n')))
    return broken || '\n';
  if (kept === 'as typed') return ' ';
  return broken || ' ';
}

const squash = (text: string) => text.replace(/[ \t\n\r\f\v]+/g, '');

/**
 * `typed` laid out as `written` lays it out, gap by gap (see `shaped`).
 * Throws when `written` holds anything but `typed`'s pieces, in order.
 * Exported for its tests: they write layouts the formatter does not make.
 */
export function reshape(
  typed: string,
  written: string,
  engine: Engine,
): string {
  const items = read(typed, engine);
  const gaps = gapsOf(typed, items);
  // The written gap before each item, found by reading the written text
  // as the typed items.
  const before: string[] = [];
  let at = 0;
  for (const item of items) {
    let start = at;
    while (start < written.length && SPACE.test(written[start] ?? '')) start++;
    let end = start + item.text.length;
    if (!written.startsWith(item.text, start)) {
      // The formatter indents the lines of a block comment: it goes back
      // as typed.
      const moved =
        item.kind === 'comment' && written.startsWith('/*', start)
          ? commentEnd(written, start, engine)
          : -1;
      if (
        moved < 0 ||
        squash(written.slice(start, moved)) !== squash(item.text)
      )
        throw new Error(LEFT_AS_IS);
      end = moved;
    }
    before.push(written.slice(at, start));
    at = end;
  }
  if (written.slice(at).trim()) throw new Error(LEFT_AS_IS);
  const lead = /^[ \t\n\r\f\v]*/.exec(typed)?.[0] ?? '';
  let out = lead;
  items.forEach((item, k) => {
    out += item.text;
    if (k === items.length - 1) return;
    out += shaped(gaps[k] ?? '', before[k + 1] ?? '', lineBreakKept(items, k));
  });
  return out + typed.slice(endRun(typed, SPACE, lead.length));
}

/**
 * The check made before the editor text is replaced, independent of the
 * formatter: `written` is `typed` with only its whitespace reshaped. The
 * pieces between whitespace are the same; the strings, quoted names,
 * comments and dollar bodies are the same, byte for byte, in order; a line
 * comment still ends at a line break; and two strings have a line break
 * between them where they had one.
 */
export function onlyLayoutChanged(
  typed: string,
  written: string,
  engine: Engine,
): boolean {
  const pieces = (text: string) => text.split(/[ \t\n\r\f\v]+/).filter(Boolean);
  const a = pieces(typed),
    b = pieces(written);
  if (a.length !== b.length || a.some((piece, k) => piece !== b[k]))
    return false;
  let x: Item[], y: Item[];
  try {
    x = read(typed, engine);
    y = read(written, engine);
  } catch {
    return false;
  }
  const kept = (items: Item[]) => items.filter((item) => item.kind !== 'char');
  const p = kept(x),
    q = kept(y);
  if (p.length !== q.length || p.some((item, k) => item.text !== q[k]?.text))
    return false;
  if (x.length !== y.length) return false;
  const g = gapsOf(typed, x),
    h = gapsOf(written, y);
  return x.every((_, k) => {
    if (k === x.length - 1) return true;
    const rule = lineBreakKept(x, k);
    const typedBreak = (g[k] ?? '').includes('\n'),
      writtenBreak = (h[k] ?? '').includes('\n');
    if (rule === 'always') return writtenBreak;
    if (rule === 'as typed') return typedBreak === writtenBreak;
    return true;
  });
}

/** The longest line that joining may make. */
const WIDTH = 80;

type Line = {
  text: string;
  indent: number;
  /** Starts inside a string, a quoted name or a block comment. */
  continued: boolean;
  /** Must keep its line break: holds a comment, or ends inside a literal. */
  fixed: boolean;
};

/** `text` as lines, each marked with whether it starts inside a literal and
 * whether it must keep its line break, read as `engine` does. */
function scan(text: string, engine: Engine): Line[] {
  // Which characters are inside a literal or comment, and which lines hold
  // a comment.
  const inside = new Uint8Array(text.length + 1);
  const commented = new Uint8Array(text.length + 1);
  for (const item of read(text, engine)) {
    if (item.kind === 'char') continue;
    const end = item.start + item.text.length;
    inside.fill(1, item.start, end);
    if (item.kind !== 'literal') commented.fill(1, item.start, end);
  }
  const lines: Line[] = [];
  let start = 0;
  while (start <= text.length) {
    const found = text.indexOf('\n', start);
    const end = found < 0 ? text.length : found;
    const raw = text.slice(start, end);
    const continued = start > 0 && inside[start - 1] === 1;
    const kept = continued ? raw : raw.trimStart();
    lines.push({
      text: kept,
      indent: raw.length - kept.length,
      continued,
      fixed: inside[end] === 1 || commented.subarray(start, end).includes(1),
    });
    start = end + 1;
  }
  return lines;
}

type Node = { line: Line; children: Node[] };

/** Lines into a tree by indentation. A line that starts inside a literal
 * belongs to the line before it; a line that closes a bracket opened at the
 * end of the line above it at the same indent ends that line's part. */
function tree(lines: Line[]): Node[] {
  const roots: Node[] = [];
  const stack: Node[] = [];
  let last: Node | undefined;
  for (const line of lines) {
    const node: Node = { line, children: [] };
    if (line.continued && last) {
      last.children.push(node);
      continue;
    }
    const top = () => stack[stack.length - 1];
    while (stack.length && (top()?.line.indent ?? 0) > line.indent) stack.pop();
    const open = top();
    if (open && open.line.indent === line.indent) {
      stack.pop();
      // `x AS (` … `)`: the closing line ends the part it opened.
      if (/^\)/.test(line.text) && /\($/.test(open.line.text)) {
        open.children.push(node);
        last = node;
        continue;
      }
    }
    (top()?.children ?? roots).push(node);
    stack.push(node);
    last = node;
  }
  return roots;
}

const flatten = (node: Node): Line[] => [
  node.line,
  ...node.children.flatMap(flatten),
];
/** A part can be joined when none of its inner line breaks must stay (the
 * last line may end with a comment: the part ends there). */
const joinable = (nodes: Node[]) =>
  nodes
    .flatMap(flatten)
    .slice(0, -1)
    .every((line) => !line.fixed);
function joined(nodes: Node[]): string {
  let out = '';
  // Whether `out` ends with an opening bracket. Asking the growing text
  // itself makes the browser copy all of it again for each line.
  let open = false;
  for (const { text } of nodes.flatMap(flatten)) {
    if (out && !open && !text.startsWith(')')) out += ' ';
    out += text;
    if (text) open = text.endsWith('(');
  }
  return out;
}
/** The part as lines: one when it fits, else its first line and its parts. */
function layout(node: Node, out: string[]) {
  const indent = node.line.continued ? '' : ' '.repeat(node.line.indent);
  const one = joined([node]);
  if (joinable([node]) && indent.length + one.length <= WIDTH) {
    out.push(indent + one);
    return;
  }
  out.push(indent + node.line.text);
  for (const child of node.children) {
    if (child.line.continued) {
      out.push(child.line.text);
      for (const rest of child.children) layout(rest, out);
    } else layout(child, out);
  }
}

/** One statement: on one line when it fits, else part by part. */
function statement(lines: Line[]): string {
  const roots = tree(lines);
  const one = joined(roots);
  if (joinable(roots) && one.length <= WIDTH) return one;
  const out: string[] = [];
  for (const root of roots) layout(root, out);
  return out.join('\n');
}

/** The library's layout, joined where it fits, on `sql`'s own gaps. */
function layOut(sql: string, engine: Engine): string {
  const laidOut = format(sql, {
    language: 'postgresql',
    keywordCase: 'preserve',
  });
  let lines: Line[];
  try {
    lines = scan(laidOut, engine);
  } catch {
    // The formatter read a quote or comment differently.
    throw new Error(LEFT_AS_IS);
  }
  // Statements are apart by a blank line outside any literal.
  const statements: Line[][] = [[]];
  for (const line of lines)
    if (!line.text && !line.continued) statements.push([]);
    else statements[statements.length - 1]?.push(line);
  const result = statements
    .filter((part) => part.length)
    .map(statement)
    .join('\n\n');
  return reshape(sql, result, engine);
}

/** Why Format cannot be used on a cluster of `engine`, or nothing when it
 * can: it formats PostgreSQL only. */
export function formatUnavailable(engine: Engine): string | undefined {
  if (engine === 'postgres') return undefined;
  return engine === 'mysql'
    ? 'Format is not available on MySQL yet. It works on PostgreSQL only.'
    : 'Format works on PostgreSQL only.';
}

/**
 * Formats `sql` for `engine`: a statement that fits in 80 characters stays
 * on one line; otherwise each clause that fits stays on one line. Only
 * line breaks and indentation change, on the gaps that were typed (see
 * the top of this file). Formatting the result again gives the same text.
 * Throws, and the SQL stays as it is, when the engine is not PostgreSQL,
 * when the SQL cannot be read (an unclosed quote or comment), when it
 * holds something the reader is not sure of, or when the check before
 * returning fails.
 */
export function formatSql(sql: string, engine: Engine): string {
  const unavailable = formatUnavailable(engine);
  if (unavailable) throw new Error(unavailable);
  const doubt = unsure(sql);
  if (doubt) throw new Error(doubt);
  // SQL that cannot be read (an unclosed quote, comment or dollar quote)
  // is said to be so, before the formatter gives its own parse error.
  read(sql, engine);
  // Laid out again, the layout may still move: it is given back only once
  // laying it out changes nothing, so a second Format changes nothing.
  let out = layOut(sql, engine);
  for (let round = 0; ; round++) {
    const again = layOut(out, engine);
    if (again === out) break;
    if (round === 2) throw new Error(LEFT_AS_IS);
    out = again;
  }
  if (!onlyLayoutChanged(sql, out, engine)) throw new Error(LEFT_AS_IS);
  return out;
}
