// The SQL text as the engine reads it, token by token: names, strings,
// comments, numbers and operators. The demo guard reads the tables a
// statement names from it.
import type { Engine } from '../api/types';

export type Token = {
  text: string;
  kind: 'word' | 'literal' | 'comment' | 'number' | 'other';
  start: number;
  /** A line break comes before it (after the previous token). */
  newline: boolean;
};

const SPACE = /[ \t\r\n\f\v]/;
/** Name characters: as both engines, any character from U+0080 on (a
 * no-break space too) belongs to a name. */
const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;
const OPERATOR = /[+\-*/<>=~!@#%^&|?:]/;

/** Where the literal starting at `i` (a quote) ends, past its closing quote,
 * or the end of the text. */
function quoted(text: string, i: number, backslash: boolean): number {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (backslash && c === '\\') {
      j++;
      continue;
    }
    if (c === quote) {
      // A doubled quote is the quote itself.
      if (text[j + 1] === quote) {
        j++;
        continue;
      }
      return j + 1;
    }
  }
  return text.length;
}

/** Reads `text` into tokens; whitespace only marks line breaks. */
export function tokens(text: string, engine: Engine): Token[] {
  const out: Token[] = [];
  let i = 0,
    newline = false;
  const push = (end: number, kind: Token['kind']) => {
    let value = text.slice(i, end);
    // Spaces at the end of a line comment are not part of it.
    if (kind === 'comment' && !value.startsWith('/*')) value = value.trimEnd();
    out.push({ text: value, kind, start: i, newline });
    newline = false;
    i = end;
  };
  while (i < text.length) {
    const c = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (SPACE.test(c)) {
      if (c === '\n') newline = true;
      i++;
      continue;
    }
    if ((c === '-' && next === '-') || (c === '#' && engine === 'mysql')) {
      const end = text.indexOf('\n', i);
      push(end < 0 ? text.length : end, 'comment');
      continue;
    }
    if (c === '/' && next === '*') {
      // PostgreSQL nests block comments; MySQL does not.
      let depth = 1,
        j = i + 2;
      while (j < text.length && depth > 0) {
        if (text.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else if (engine === 'postgres' && text.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else j++;
      }
      push(j, 'comment');
      continue;
    }
    // A dollar quote starts a token: `a$b$` is one name.
    const dollar =
      engine === 'postgres' && c === '$'
        ? /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
        : null;
    if (dollar) {
      const end = text.indexOf(dollar[0], i + dollar[0].length);
      push(end < 0 ? text.length : end + dollar[0].length, 'literal');
      continue;
    }
    if (c === "'" || c === '"' || (c === '`' && engine === 'mysql')) {
      const backslash = engine === 'mysql' && c !== '`';
      push(quoted(text, i, backslash), 'literal');
      continue;
    }
    if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < text.length && WORD.test(text[j] ?? '')) j++;
      // A prefix written against its string is one token with it: E'…',
      // N'…', X'…', B'…', _utf8mb4'…', U&'…'.
      const amp = text[j] === '&' && text[j + 1] === "'" ? 1 : 0;
      if (text[j + amp] === "'") {
        const escapes =
          engine === 'mysql' || (amp === 0 && /^[eE]$/.test(text.slice(i, j)));
        push(quoted(text, j + amp, escapes), 'literal');
        continue;
      }
      push(j, 'word');
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(next))) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Za-z_.]/.test(text[j] ?? '')) {
        // An exponent's sign: 1e-5.
        if (/[eE]/.test(text[j] ?? '') && /[+-]/.test(text[j + 1] ?? '')) j++;
        j++;
      }
      push(j, 'number');
      continue;
    }
    if (OPERATOR.test(c)) {
      let j = i + 1;
      while (
        j < text.length &&
        OPERATOR.test(text[j] ?? '') &&
        !text.startsWith('--', j) &&
        !text.startsWith('/*', j) &&
        !(engine === 'mysql' && text[j] === '#')
      )
        j++;
      push(j, 'other');
      continue;
    }
    push(i + 1, 'other');
  }
  return out;
}
