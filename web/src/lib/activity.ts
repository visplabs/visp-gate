import { readPreferences } from './preferences';
/** Tokenization is presentation only; SQL execution and analysis remain server-owned. */
export function sqlParts(sql: string): { text: string; kind: string }[] {
  return (
    sql.match(
      /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\$([\w]*)\$[\s\S]*?\$\1\$|\b[A-Za-z_][\w$]*\b|[^A-Za-z_'"`$-]+|./g,
    ) ?? []
  ).map((text) => ({
    text,
    kind: /^--|^\/\*/.test(text)
      ? 'comment'
      : /^'|^\$/.test(text)
        ? 'string'
        : /^(select|from|where|join|left|right|inner|outer|on|update|delete|insert|into|values|set|limit|offset|order|by|group|having|with|as|create|alter|drop|returning|and|or|not|null|true|false|begin|commit)$/i.test(
              text,
            )
          ? 'keyword'
          : 'plain',
  }));
}
export function statementSummary(sql: string): string {
  const source = sqlParts(sql)
    .map((part) =>
      ['string', 'comment'].includes(part.kind) ? ' ' : part.text,
    )
    .join('');
  const verb =
    source
      .trim()
      .match(/^([a-z]+)/i)?.[1]
      ?.toUpperCase() ?? 'SQL';
  const identifier =
    '(?:"(?:""|[^"])+"|`(?:``|[^`])+`|[a-z_][\\w$]*)(?:\\s*\\.\\s*(?:"(?:""|[^"])+"|`(?:``|[^`])+`|[a-z_][\\w$]*))*';
  const tables = [
    ...source.matchAll(
      new RegExp(`\\b(?:from|join|update|into|table)\\s+(${identifier})`, 'gi'),
    ),
  ].map((match) => match[1]!.replace(/\s*\.\s*/g, '.'));
  return `${verb}${tables.length ? ` · ${[...new Set(tables)].join(', ')}` : ''}`;
}
const dayFormat = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});
/** The time zone dates are shown in: UTC when the person chose it in
 * Preferences, otherwise this browser's (undefined). Day headings, date
 * presets and the date filter all use it, as the rows' times do. */
let zoneMemo: { raw: string | null; zone: string | undefined } | null = null;
export const chosenZone = (): string | undefined => {
  // Read for every row's day: parse the stored preferences only when they
  // change.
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
/** Words for that zone, said next to a date filter, with the zone named
 * ("GMT+5:30"). */
export const zoneDates = (zone = chosenZone(), now = new Date()) => {
  if (zone === 'UTC') return 'UTC dates';
  const offset = new Intl.DateTimeFormat('en', { timeZoneName: 'shortOffset' })
    .formatToParts(now)
    .find((part) => part.type === 'timeZoneName')?.value;
  return offset
    ? `Dates in your time zone (${offset})`
    : 'Dates in your time zone';
};
const dayKeyFormats = new Map<string, Intl.DateTimeFormat>();
/** The calendar day (`YYYY-MM-DD`) of an instant in `zone`. */
export function dayKey(value: string | Date, zone = chosenZone()): string {
  const key = zone ?? 'local';
  let format = dayKeyFormats.get(key);
  if (!format) {
    // en-CA writes a date as YYYY-MM-DD.
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayKeyFormats.set(key, format);
  }
  return format.format(typeof value === 'string' ? new Date(value) : value);
}
/** A calendar day `days` after (or before) `day`, both `YYYY-MM-DD`. */
const shiftDay = (day: string, days: number) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
export function dayLabel(
  value: string,
  now = new Date(),
  zone = chosenZone(),
): string {
  const day = dayKey(value, zone),
    today = dayKey(now, zone);
  return day === today
    ? 'Today'
    : day === shiftDay(today, -1)
      ? 'Yesterday'
      : dayFormat.format(new Date(`${day}T12:00:00Z`));
}
export function datePreset(
  days: number,
  now = new Date(),
  zone = chosenZone(),
): { from: string; to: string } {
  const to = dayKey(now, zone);
  return { from: shiftDay(to, -days + 1), to };
}
