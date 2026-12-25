// Times on the page, written by lib/time (docs/DESIGN.md, "Dates and
// times"). A relative time keeps its exact time at hand: a focus or a hover
// away, and in what a screen reader says.
import { useEffect, useState } from 'react';
import { Tip } from '.';
import {
  dayKey,
  expiryLabel,
  formatClock,
  formatExact,
  formatTime,
  instant,
  relativeTime,
} from '../../lib/time';

/** The clock, read again every `every` milliseconds. */
export function useNow(every = 60_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}
/** The clock as of the start of today: it changes only when the day does
 * (checked each minute), so day headings move past midnight without the
 * list drawing itself again every minute. */
export function useToday(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      const next = Date.now();
      setNow((last) => (dayKey(last) === dayKey(next) ? last : next));
    }, 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * A time shown as words ("3 min ago", "Expires in 2 hr") with more at hand
 * (`detail`; by default the exact time). The detail is in its text for a
 * screen reader, after the words. On the page the time can be focused and
 * shows the detail in a tooltip, as it does on hover. Inside a link or a
 * button (`inControl`), which cannot hold another control, it is part of
 * the control's words, with the detail on hover and on the page it opens.
 */
export function Moment({
  value,
  text,
  detail = formatExact(value),
  inControl,
}: {
  value: string;
  text: string;
  detail?: string;
  inControl?: boolean;
}) {
  const words = (
    <>
      {text}
      {/* Not copied with the words: a copied row reads as it is seen. */}
      <span className="sr-only moment-detail"> ({detail})</span>
    </>
  );
  if (inControl)
    return (
      <time dateTime={value} title={detail}>
        {words}
      </time>
    );
  // The words hold the detail for a screen reader: the tip is not heard
  // again.
  return (
    <Tip text={detail} steady said>
      <time dateTime={value} tabIndex={0}>
        {words}
      </time>
    </Tip>
  );
}

/** "3 min ago", "In 2 hr", "Oct 22"; `missing` when there is no time,
 * "Unknown" when it is not one. `sentence`: inside a sentence, lower case. */
export function RelativeTime({
  value,
  missing,
  sentence,
  inControl,
}: {
  value: string | null | undefined;
  missing?: string;
  sentence?: boolean;
  inControl?: boolean;
}) {
  const now = useNow();
  const text = relativeTime(value, now, { missing, sentence });
  if (instant(value) === null) return <>{text}</>;
  return <Moment value={value!} text={text} inControl={inControl} />;
}
/** A countdown: "Expires in 2 hr 5 min", "Expired". */
export function ExpiryTime({
  value,
  every,
  inControl,
}: {
  value: string;
  every?: number;
  inControl?: boolean;
}) {
  const now = useNow(every);
  const text = expiryLabel(value, now);
  if (instant(value) === null) return <>{text}</>;
  return <Moment value={value} text={text} inControl={inControl} />;
}
/** The time of day, for events listed under a heading that already gives
 * the day and the zone; the whole moment on focus and hover, as for a
 * relative time. */
export function ClockTime({ value }: { value: string }) {
  if (instant(value) === null) return <>{formatClock(value)}</>;
  return <Moment value={value} text={formatClock(value)} />;
}
/** A date and time in full: "Dec 5, 03:08 GMT+5:30", with the year when
 * it is not this year, or always (`year="always"`: an expiry, a sign-in, a
 * creation); `missing` when there is none. */
export function DateTime({
  value,
  year,
  missing,
}: {
  value: string | null | undefined;
  year?: 'auto' | 'always';
  missing?: string;
}) {
  const text = formatTime(value, { year, missing });
  if (instant(value) === null) return <>{text}</>;
  return <time dateTime={value!}>{text}</time>;
}
