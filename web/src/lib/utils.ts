import { ApiError } from '../api/errors';
/** How long a check took: "<1 ms" when it was measured and took less than
 * a millisecond (the gateway counts whole milliseconds, so it sends 0),
 * "186 ms" otherwise; `null` when it was not measured, so no latency is
 * shown at all. */
export function latencyText(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  return ms < 1 ? '<1 ms' : `${Math.round(ms).toLocaleString('en-US')} ms`;
}
/** "1,200 matching of 1,200 loaded queries": both numbers formatted. */
export function matchingOf(
  matching: number,
  loaded: number,
  one: string,
  many?: string,
): string {
  return `${matching.toLocaleString('en-US')} matching of ${counted(loaded, one, many)}`;
}
/** "1 grant", "3 grants": a number with its noun in the right form. */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}
/** Text that ends as a sentence does: a full stop is added only where no
 * end is there already (".", "!", "?", ":" or an ellipsis). */
const sentence = (text: string) =>
  /[.!?:…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
export function message(error: unknown): string {
  if (
    error instanceof ApiError &&
    (error.code === 'busy' || error.code === 'rate_limited')
  )
    // The server may already say when ("Too many login attempts; try
    // again later"): the advice is given once.
    return /try again|\bwait\b/i.test(error.message)
      ? sentence(error.message)
      : `${sentence(error.message)} Wait a moment before trying again.`;
  // fetch() rejects with a TypeError when the gateway cannot be reached;
  // its own words ("Failed to fetch") mean nothing to a person.
  if (
    error instanceof TypeError &&
    /failed to fetch|networkerror|load failed/i.test(error.message)
  )
    return 'The gateway could not be reached. Check your connection, then try again.';
  return error instanceof Error
    ? error.message
    : 'Something went wrong. Please retry.';
}
export function loginMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 401)
    return 'Invalid credentials or temporarily locked account. After repeated failed sign-ins, wait 15 minutes before trying again.';
  return message(error);
}
export function isCidr(value: string): boolean {
  const [address, prefix, extra] = value.trim().split('/');
  if (
    !address ||
    prefix === undefined ||
    extra !== undefined ||
    !/^\d+$/.test(prefix)
  )
    return false;
  if (address.includes(':')) {
    if (Number(prefix) > 128 || !/^[\da-f:.]+$/i.test(address)) return false;
    try {
      // The browser's URL parser validates IPv6 compression and group counts.
      return new URL(`http://[${address}]/`).hostname.startsWith('[');
    } catch {
      return false;
    }
  }
  const octets = address.split('.');
  return (
    Number(prefix) <= 32 &&
    octets.length === 4 &&
    octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}
export function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const cellText = (value: unknown) =>
  value === null || value === undefined
    ? ''
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
/** Quotes CSV cells and neutralizes formula prefixes, including leading whitespace. */
export function csvCell(value: unknown): string {
  const text = cellText(value);
  const safe =
    typeof value === 'string' &&
    (/^\s*[=+\-@]/.test(value) || /^[\t\r\n]/.test(value))
      ? `'${text}`
      : text;
  return `"${safe.replaceAll('"', '""')}"`;
}
/** Up to two capitals for an avatar: the first letters of the first and
 * last words ("Mary Jane Watson" is MW), whole characters (an emoji or an
 * accented letter is not cut, a ligature is read as its letters), never a
 * bracket or a quote before the name, upper-cased one by one ("ßen" stays
 * one letter); "?" when there is no name. */
export const initials = (name: string) => {
  const first = (word: string) => {
    const letter =
      Array.from(word).find((character) =>
        /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(character),
      ) ?? '';
    const upper = letter.toUpperCase();
    // Some letters become two when upper-cased (ß is SS).
    return Array.from(upper).length === 1 ? upper : letter;
  };
  // Composed first: "é" written as e + accent is one letter, "ﬁ" is f, i.
  const letters = name.normalize('NFKC').split(/\s+/).map(first);
  const words = letters.filter(Boolean);
  if (!words.length) return '?';
  return words.length === 1 ? words[0]! : words[0]! + words[words.length - 1]!;
};
