// A time as a database value, in a row of data: every part shown (year,
// seconds), so two different values never read the same.
import { readPreferences } from './preferences';

/** A timestamp with its zone, as databases send it
 * (`2026-11-20 19:58:32.099966+00`). */
const ZONED =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)$/;
/** A timestamp without a zone (`timestamp without time zone`). */
const LOCAL = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?$/;

const formats = new Map<string, Intl.DateTimeFormat>();
function format(utc: boolean) {
  const key = utc ? 'utc' : 'local';
  let found = formats.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
      timeZone: utc ? 'UTC' : undefined,
    });
    formats.set(key, found);
  }
  return found;
}

/**
 * How a time value reads in a row of data: `2026-11-02 19:58:32 UTC` in
 * the zone chosen in Preferences, with the year and the seconds; a time
 * without a zone keeps its own clock, without the fraction. `null` when
 * the value is not a real time (`2026-02-30`, which a parser would roll
 * over to March): it is then shown as sent.
 */
export function timeValue(value: string): string | null {
  const local = LOCAL.exec(value);
  if (local) return valid(value) ? local[1]!.replace('T', ' ') : null;
  const zoned = ZONED.exec(value);
  if (!zoned) return null;
  const [, y, mo, d, h, mi, s = '00', zone] = zoned;
  // `+00` and `+0530` are read the same everywhere as `+00:00`, `+05:30`.
  const digits = zone === 'Z' ? '0000' : zone!.slice(1).replace(':', '');
  const offset =
    (zone!.startsWith('-') ? -1 : 1) *
    (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0));
  const instant =
    Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!) - offset * 60_000;
  // The written date must be the date it stands for (no rollover).
  const back = new Date(instant + offset * 60_000);
  if (
    back.getUTCFullYear() !== +y! ||
    back.getUTCMonth() !== +mo! - 1 ||
    back.getUTCDate() !== +d! ||
    back.getUTCHours() !== +h!
  )
    return null;
  const parts = Object.fromEntries(
    format(readPreferences().timezone === 'utc')
      .formatToParts(new Date(instant))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName}`;
}
/** A date and time without a zone that exists on the calendar. */
function valid(value: string) {
  const [y, mo, d] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y!, mo! - 1, d!));
  return date.getUTCMonth() === mo! - 1 && date.getUTCDate() === d;
}
