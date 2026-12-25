import { useId, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { CalendarDays, Check } from 'lucide-react';
import { Button, Field, FormError } from '.';
import {
  dayKey,
  datePreset,
  chosenZone,
  isDay,
  noonOf,
  shiftDay,
  zoneDates,
} from '../../lib/time';
/** The date range an address asks for (`from`, `to`). Anyone can write an
 * address: a value that is not a day, or a start after the end, is not
 * applied (the range is then open at both ends) and `error` says why. */
export function readDateRange(params: URLSearchParams): {
  from: string;
  to: string;
  error: string | null;
} {
  const from = params.get('from') ?? '',
    to = params.get('to') ?? '';
  const wrong = [from, to].filter((value) => value && !isDay(value));
  const error = wrong.length
    ? `The address asks for a date range that is not a date (${wrong
        .map((value) => `“${value.slice(0, 40)}”`)
        .join(', ')}), so no date range is applied. Choose the dates again.`
    : from && to && from > to
      ? `The address asks for a date range that starts after it ends (${from} – ${to}), so no date range is applied. Choose the dates again.`
      : null;
  return error ? { from: '', to: '', error } : { from, to, error };
}
export function DateRange({
  from,
  to,
  error,
  onChange,
}: {
  from: string;
  to: string;
  /** Why the range the address asked for is not applied
   * (`readDateRange`): said beside the button, which is marked. */
  error?: string | null;
  onChange: (range: { from: string; to: string }) => void;
}) {
  const [open, setOpen] = useState(false),
    [custom, setCustom] = useState(false);
  const errorId = useId();
  const range = from || to ? `${from || 'Start'} – ${to || 'Now'}` : null;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button
          aria-label={range ? `${range}, date range` : 'Date range'}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        >
          <CalendarDays size={16} />
          {range ?? 'Date range'}
        </Button>
      </Popover.Trigger>
      {error && <FormError id={errorId}>{error}</FormError>}
      <Popover.Portal>
        <Popover.Content
          className="popover date-range-popover"
          align="end"
          collisionPadding={8}
        >
          <div className="date-range-presets">
            {[
              { days: 1, label: 'Today' },
              { days: 7, label: 'Last 7 days' },
              { days: 30, label: 'Last 30 days' },
            ].map((item) => {
              const range = datePreset(item.days);
              return (
                <Button
                  variant="ghost"
                  key={item.days}
                  onClick={() => {
                    onChange(range);
                    setOpen(false);
                  }}
                >
                  {item.label}
                  {from === range.from && to === range.to && (
                    <Check size={14} />
                  )}
                </Button>
              );
            })}
            <Button variant="ghost" onClick={() => setCustom(true)}>
              Custom{custom && <Check size={14} />}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                onChange({ from: '', to: '' });
                setOpen(false);
              }}
            >
              All dates
            </Button>
          </div>
          {custom && (
            <CustomRange
              from={from}
              to={to}
              onChange={onChange}
              onDone={() => setOpen(false)}
            />
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
/** Two dates typed by hand. Only a whole range is applied: while an end
 * is half typed, or the start is after the end, the range that was applied
 * stays, the fields keep what was typed and say what is missing. */
function CustomRange({
  from,
  to,
  onChange,
  onDone,
}: {
  from: string;
  to: string;
  onChange: (range: { from: string; to: string }) => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState({ from, to });
  // A date field with some of its parts empty reports no value at all,
  // like an empty one: only the field knows which of the two it is.
  const [partial, setPartial] = useState({ from: false, to: false });
  const [editing, setEditing] = useState<End | null>(null);
  // A year still being typed (0002, 0020, 0202 on the way to 2026) is not
  // a date yet either, nor one with a fifth digit (20201): a day is
  // YYYY-MM-DD.
  const short = (value: string) =>
    !!value && (value.length !== 10 || Number(value.slice(0, 4)) < 1000);
  const fields = {
    from: useRef<HTMLInputElement>(null),
    to: useRef<HTMLInputElement>(null),
  };
  const unfinished = {
    from: partial.from || short(draft.from),
    to: partial.to || short(draft.to),
  };
  const waiting = unfinished.from || unfinished.to;
  const inverted =
    !waiting && !!draft.from && !!draft.to && draft.from > draft.to;
  /** Reads a field after anything that may have changed it. A key can
   * empty a half-typed field without any change of its value, so keys and
   * leaving the field are read too. */
  const read = (key: End, field: HTMLInputElement) => {
    const next = { ...draft, [key]: field.value };
    // The other field is read too: what it holds is its own, and a change
    // here must not leave its note stale.
    const other: End = key === 'from' ? 'to' : 'from';
    const half = {
      ...partial,
      [key]: field.validity.badInput,
      [other]: fields[other].current?.validity.badInput ?? partial[other],
    };
    if (next[key] !== draft[key]) setDraft(next);
    if (half[key] !== partial[key]) setPartial(half);
    if (half.from || half.to || short(next.from) || short(next.to)) return;
    if (next.from && next.to && next.from > next.to) return;
    // Both ends apply together, so fixing one end also applies the other.
    if (next.from !== from || next.to !== to) onChange(next);
  };
  const field = (key: End) => ({
    ref: fields[key],
    type: 'date',
    // Four digits of year at most; the other field's date is not a limit
    // here (a start after the end is said in words), so typing in one
    // field never changes what the other one holds.
    max: '9999-12-31',
    value: draft[key],
    onChange: (event: { currentTarget: HTMLInputElement }) =>
      read(key, event.currentTarget),
    onKeyUp: (event: { currentTarget: HTMLInputElement }) =>
      read(key, event.currentTarget),
    onFocus: () => setEditing(key),
    onBlur: (event: { currentTarget: HTMLInputElement }) => {
      setEditing(null);
      read(key, event.currentTarget);
    },
    // A date being typed is not marked wrong until its field is left.
    'aria-invalid':
      inverted || (unfinished[key] && editing !== key) || undefined,
    'aria-describedby': inverted
      ? 'date-range-error'
      : unfinished[key]
        ? 'date-range-unfinished'
        : undefined,
  });
  return (
    <div className="date-custom">
      <Field label="From date">
        <input {...field('from')} />
      </Field>
      <Field label="Through date">
        <input {...field('to')} />
      </Field>
      {inverted && (
        <FormError id="date-range-error">
          The start is after the end. Change one of the dates.
        </FormError>
      )}
      {waiting && (
        <p className="date-unfinished" role="status" id="date-range-unfinished">
          {unfinished.from && unfinished.to
            ? 'The From and Through dates are not whole dates'
            : `The ${unfinished.from ? 'From' : 'Through'} date is not a whole date`}{' '}
          yet, so the range has not changed. Finish it or clear it.
        </p>
      )}
      <p className="muted">{zoneDates(undefined, noonOf(from))}</p>
      {/* A range that is not applied cannot be closed as if it were. */}
      <Button onClick={onDone} disabled={inverted || waiting}>
        Done
      </Button>
    </div>
  );
}
type End = 'from' | 'to';
/** The range to ask the server for, which reads days in UTC: one day more
 * on each side, so that it holds every moment of the chosen days in any
 * time zone. `inDateRange` then leaves out what is not in them. An end that
 * cannot be moved (the calendar's first or last day) is left open. */
export function serverDateRange(
  from: string,
  to: string,
): { from?: string; to?: string } {
  const wider = (day: string, by: number) => {
    const moved = day && shiftDay(day, by);
    return moved && isDay(moved) ? moved : undefined;
  };
  return { from: wider(from, -1), to: wider(to, 1) };
}
/** The rows (newest first) already go back past the first day of the
 * range, so older pages hold nothing that is in it. */
export function startReached(
  rows: readonly { created_at: string }[],
  from: string,
  zone = chosenZone(),
): boolean {
  const day =
    from && rows.length ? dayKey(rows.at(-1)!.created_at, zone) : null;
  // A day past the year 9999 is no text to compare.
  return day !== null && isDay(day) && day < from;
}
/** Inclusive calendar-day filtering of rows in the chosen time zone (the
 * one they are shown in): the exact trim of what `serverDateRange` got. */
export function inDateRange(
  value: string,
  from: string,
  to: string,
  zone = chosenZone(),
): boolean {
  const day = dayKey(value, zone);
  // A row whose time is not one is in no range, and shown without one.
  if (day === null) return !from && !to;
  return (!from || day >= from) && (!to || day <= to);
}
