// Every date and time the console shows is written here, and only here
// (docs/DESIGN.md, "Dates and times"). The console's words are English, so
// times are too: one English locale, in the browser's time zone, or UTC
// when the person chose it in Preferences.
import { readPreferences } from './preferences';

const LOCALE = 'en-US';
const MINUTE = 60_000;
/** How far the gateway's clock may run ahead of this browser's. */
const SKEW = MINUTE;
/** Further away than this, a relative time is a date. */
const RELATIVE_DAYS = 30;

type Zone = string | undefined;
type Moment = string | number | Date | null | undefined;

/** The time zone dates are shown in: UTC when the person chose it in
 * Preferences, otherwise this browser's (undefined). Headings, presets,
 * filters and every time on the page use it. */
let zoneMemo: { raw: string | null; zone: Zone } | null = null;
export const chosenZone = (): Zone => {
  // Read for every row: parse the stored preferences only when they change.
  let raw: string | null = null;
  try {
    raw = localStorage.getItem('vda.preferences');
  } catch {
    // No storage: the default, this browser's zone.
  }
  if (zoneMemo?.raw !== raw || !zoneMemo)
    zoneMemo = {
      raw,
      zone: readPreferences().timezone === 'utc' ? 'UTC' : undefined,
    };
  return zoneMemo.zone;
};

const formats = new Map<string, Intl.DateTimeFormat>();
const STYLES = {
  // "Dec 5, 03:08 GMT+5:30"; with the year "Dec 5, 2025, 03:08 GMT+5:30".
  time: {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  },
  timeYear: {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  },
  // "Dec 5, 2026, 03:08:15 GMT+5:30": a relative time's exact time.
  exact: {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  },
  // "03:08:15": under a heading that gives the day and the zone.
  clock: {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  },
  // "Dec 5"; "Dec 5, 2025".
  date: { month: 'short', day: 'numeric' },
  dateYear: { year: 'numeric', month: 'short', day: 'numeric' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
type Style = keyof typeof STYLES | 'day' | 'value';
/** Intl formatters are costly to build; a grid formats many times. */
function format(style: Style, zone: Zone): Intl.DateTimeFormat {
  const key = `${style} ${zone ?? 'local'}`;
  let found = formats.get(key);
  if (!found) {
    found =
      style === 'day'
        ? // en-CA writes a date as YYYY-MM-DD.
          new Intl.DateTimeFormat('en-CA', {
            timeZone: zone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          })
        : style === 'value'
          ? new Intl.DateTimeFormat('en-CA', {
              timeZone: zone,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hourCycle: 'h23',
              timeZoneName: 'short',
            })
          : new Intl.DateTimeFormat(LOCALE, {
              ...STYLES[style],
              timeZone: zone,
            });
    formats.set(key, found);
  }
  return found;
}

/** The instant a timestamp stands for, in milliseconds; `null` when there
 * is none, it is not a date and time, or it is zero (1970-01-01 or before,
 * which a system writes for "never set"). */
export function instant(value: Moment): number | null {
  let at: number;
  if (value instanceof Date) at = value.getTime();
  else if (typeof value === 'number') at = value;
  else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value))
    at = Date.parse(value);
  else return null;
  return Number.isFinite(at) && at > 0 ? at : null;
}
const isMissing = (value: Moment) =>
  value === null || value === undefined || value === '';

interface Options {
  /** The zone to write it in; by default the one the person chose. */
  zone?: Zone;
}
interface AbsoluteOptions extends Options {
  /** `auto`: the year only when it is not this year. `always`: for a time
   * that can be far away (an expiry, a last sign-in, a creation). */
  year?: 'auto' | 'always';
  /** What to say when there is no time ("Never"); "Unknown" by default. A
   * value that is not a time always reads "Unknown". */
  missing?: string;
  now?: number;
}
const sameYear = (at: number, now: number, zone: Zone) =>
  format('day', zone).format(at).slice(0, 4) ===
  format('day', zone).format(now).slice(0, 4);

/** A moment as a date and time: "Dec 5, 03:08 GMT+5:30", with the year
 * when it is not this year or `year: 'always'`. */
export function formatTime(
  value: Moment,
  {
    year = 'auto',
    missing = 'Unknown',
    now = Date.now(),
    zone = chosenZone(),
  }: AbsoluteOptions = {},
): string {
  const at = instant(value);
  if (at === null) return isMissing(value) ? missing : 'Unknown';
  const full = year === 'always' || !sameYear(at, now, zone);
  return format(full ? 'timeYear' : 'time', zone).format(at);
}
/** A moment as a date alone: "Dec 5", "Dec 5, 2025". */
export function formatDate(
  value: Moment,
  {
    year = 'auto',
    missing = 'Unknown',
    now = Date.now(),
    zone = chosenZone(),
  }: AbsoluteOptions = {},
): string {
  const at = instant(value);
  if (at === null) return isMissing(value) ? missing : 'Unknown';
  const full = year === 'always' || !sameYear(at, now, zone);
  return format(full ? 'dateYear' : 'date', zone).format(at);
}
/** Every part of a moment, for its exact time beside a relative one:
 * "Dec 5, 2026, 03:08:15 GMT+5:30". */
export function formatExact(
  value: Moment,
  { zone = chosenZone() }: Options = {},
): string {
  const at = instant(value);
  return at === null ? 'Unknown' : format('exact', zone).format(at);
}
/** The time of day alone, 24-hour: "03:08:15", for events listed under a
 * heading that gives their day and zone. */
export function formatClock(
  value: Moment,
  { zone = chosenZone() }: Options = {},
): string {
  const at = instant(value);
  return at === null ? 'Unknown' : format('clock', zone).format(at);
}

/** How long until a moment `ms` away: "45 min", "2 hr 5 min", "3 days";
 * `null` past a month, where a date says it better. Under a day a
 * countdown rounds up to the next minute (`up`: "Expires in 2 min" from
 * 61 s), so it never says less time is left than there is. From 24 hours
 * on, it says whole days, rounded down ("1 day" for 47 hr 59 min), as
 * every span does. A moment ahead rounds down to the minute ("In 1 min"
 * from 61 s to 119 s) and keeps its minutes ("In 1 hr 59 min"), where one
 * in the past keeps only its largest unit ("1 hr ago" for 1 hr 59 min). */
function span(ms: number, up = true): string | null {
  const minutes = Math.max(1, (up ? Math.ceil : Math.floor)(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60),
    rest = minutes % 60;
  if (hours < 24) return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
  const days = Math.floor(minutes / (24 * 60));
  if (days > RELATIVE_DAYS) return null;
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}
interface RelativeOptions extends Options {
  /** What to say when there is no time; "Unknown" by default. */
  missing?: string;
  /** In the middle of a sentence: "just now", "in 2 hr" (a date keeps its
   * capital). */
  sentence?: boolean;
}
/** How long ago a moment was: "Just now", "5 min ago", "3 hr ago",
 * "2 days ago"; one more than a minute ahead of the clock reads "In 2 hr",
 * never "Just now". Over a month away it is the date ("Oct 22",
 * "Oct 22, 2025"). */
export function relativeTime(
  value: Moment,
  now: number,
  {
    missing = 'Unknown',
    sentence = false,
    zone = chosenZone(),
  }: RelativeOptions = {},
): string {
  const at = instant(value);
  const words = (text: string) =>
    sentence ? text.charAt(0).toLowerCase() + text.slice(1) : text;
  if (at === null) return words(isMissing(value) ? missing : 'Unknown');
  const date = () => formatDate(at, { now, zone });
  // Less than a minute ahead is the difference between the server's clock
  // and this browser's: now. Further ahead is never "Just now".
  if (at > now + SKEW) {
    const until = span(at - now, false);
    return until ? words(`In ${until}`) : date();
  }
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 60) return words('Just now');
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
  const days = Math.floor(seconds / 86400);
  if (days > RELATIVE_DAYS) return date();
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}
/** A countdown in the units of relative times: "Expires in 1 hr 15 min",
 * "Expires in 30 days", "Expired"; further than a month, the date. */
export function expiryLabel(
  value: Moment,
  now: number,
  { zone = chosenZone() }: Options = {},
): string {
  const at = instant(value);
  if (at === null) return 'Expiry unknown';
  if (at <= now) return 'Expired';
  const until = span(at - now);
  return until
    ? `Expires in ${until}`
    : `Expires ${formatDate(at, { year: 'always', zone })}`;
}

/** What is left before a moment, in a countdown's units ("20 hr", "1 day",
 * "7 days"), so it reads as an expiry does; `null` when it has passed, is
 * not a time, or is more than `days` days away. */
export function timeLeft(
  value: Moment,
  now: number,
  days = RELATIVE_DAYS,
): string | null {
  const at = instant(value);
  if (at === null || at <= now || at - now > days * 24 * 60 * MINUTE)
    return null;
  return span(at - now);
}

/** The calendar day (`YYYY-MM-DD`) of a moment in `zone`; `null` when it
 * is not a time. */
export function dayKey(value: Moment, zone = chosenZone()): string | null {
  const at = instant(value);
  return at === null ? null : format('day', zone).format(at);
}
/** A day as the address and the date fields write it (2026-12-01): a day
 * of the calendar, with a whole year. */
export function isDay(value: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return false;
  const year = Number(parts[1]),
    month = Number(parts[2]) - 1,
    day = Number(parts[3]);
  const date = new Date(Date.UTC(year, month, day));
  return (
    year >= 1000 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day
  );
}
/** A calendar day `days` after (or before) `day`, both `YYYY-MM-DD`. */
export const shiftDay = (day: string, days: number) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
/** A day heading: "Today", "Yesterday", "Dec 3", "Dec 3, 2025"; "Unknown
 * date" for rows whose time is not one. Pass the clock as it is now, so a
 * list left open past midnight moves its rows to Yesterday. */
export function dayLabel(
  value: Moment,
  now: number | Date = Date.now(),
  zone = chosenZone(),
): string {
  const day = dayKey(value, zone),
    today = dayKey(now, zone)!;
  if (day === null) return 'Unknown date';
  if (day === today) return 'Today';
  if (day === shiftDay(today, -1)) return 'Yesterday';
  // The day as written, read at noon UTC so no zone moves it.
  return format(
    day.slice(0, 4) === today.slice(0, 4) ? 'date' : 'dateYear',
    'UTC',
  ).format(Date.parse(`${day}T12:00:00Z`));
}
/** Noon of a calendar day (`YYYY-MM-DD`) in this browser's zone, or now:
 * the moment whose zone name a filter of that day is said in. */
export const noonOf = (day: string | undefined): number => {
  const at = day ? Date.parse(`${day}T12:00:00`) : NaN;
  return Number.isFinite(at) ? at : Date.now();
};
/** The last `days` calendar days, through today, in `zone`. */
export function datePreset(
  days: number,
  now: number | Date = Date.now(),
  zone = chosenZone(),
): { from: string; to: string } {
  const to = dayKey(now, zone)!;
  return { from: shiftDay(to, -days + 1), to };
}
/** Words for the zone dates are in, said next to a date filter, with the
 * zone named as the rows name it ("GMT+5:30", "EST"), on the day `on` (the
 * first day of a filter): a July filter is in summer time. */
export const zoneDates = (
  zone = chosenZone(),
  on: Date | number = new Date(),
) => {
  if (zone === 'UTC') return 'UTC dates';
  const offset = new Intl.DateTimeFormat(LOCALE, {
    timeZone: zone,
    timeZoneName: 'short',
  })
    .formatToParts(on)
    .find((part) => part.type === 'timeZoneName')?.value;
  return offset
    ? `Dates in your time zone (${offset})`
    : 'Dates in your time zone';
};

/** A timestamp with its zone, as databases send it
 * (`2026-11-20 19:58:32.099966+00`). */
const ZONED =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)$/;
/** A timestamp without a zone (`timestamp without time zone`). */
const LOCAL = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
/**
 * A time as a database value, in a row of data (the console's results, an
 * approval's preview): `2026-11-02 19:58:32 UTC`, every part shown (year,
 * seconds, and the fraction of a second as sent) so two different values
 * never read the same, in the chosen zone; a time without a zone keeps its
 * own clock.
 * `null` when the value is not a real time (`2026-02-30`, which a parser
 * would roll over to March): it is then shown as sent.
 */
export function timeValue(value: string): string | null {
  const local = LOCAL.exec(value);
  if (local) return validDay(value) ? local[1]!.replace('T', ' ') : null;
  const zoned = ZONED.exec(value);
  if (!zoned) return null;
  const [, y, mo, d, h, mi, s = '00', fraction = '', zone] = zoned;
  // `+00` and `+0530` are read the same everywhere as `+00:00`, `+05:30`.
  const digits = zone === 'Z' ? '0000' : zone!.slice(1).replace(':', '');
  const offset =
    (zone!.startsWith('-') ? -1 : 1) *
    (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0));
  const at = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!) - offset * MINUTE;
  // The written date must be the date it stands for (no rollover).
  const back = new Date(at + offset * MINUTE);
  if (
    back.getUTCFullYear() !== +y! ||
    back.getUTCMonth() !== +mo! - 1 ||
    back.getUTCDate() !== +d! ||
    back.getUTCHours() !== +h!
  )
    return null;
  const parts = Object.fromEntries(
    format('value', chosenZone())
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}${fraction} ${parts.timeZoneName}`;
}
/** A date and time without a zone that exists on the calendar. */
function validDay(value: string) {
  const [y, mo, d] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y!, mo! - 1, d!));
  return date.getUTCMonth() === mo! - 1 && date.getUTCDate() === d;
}
