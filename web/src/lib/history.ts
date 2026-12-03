// Query history rows in words: what the gate decided and how each run ended.
import type { HistoryEntry } from '../api/types';
import { verdictOfHistory, type GateVerdict } from './verdict';

/** How a run ended, in the words the Status column and its filter use. */
export function runStatusWords(status: HistoryEntry['status']): string {
  switch (status) {
    case 'ok':
      return 'Completed';
    case 'running':
      return 'Running';
    case 'blocked':
      return 'Blocked';
    case 'error':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'unknown':
      return 'Outcome unknown';
  }
}

/** How a run ended without a result: it failed, a person cancelled it,
 * or nobody knows. None of them is a decision of the gate. */
export type RunEnding = Extract<
  HistoryEntry['status'],
  'error' | 'cancelled' | 'unknown'
>;
/** Strong colour means attention: a failure is coral, an unknown outcome
 * amber (it may have run); a cancelled run is what the person asked for. */
export function endingTone(
  ending: RunEnding,
): 'danger' | 'warning' | 'neutral' {
  switch (ending) {
    case 'error':
      return 'danger';
    case 'unknown':
      return 'warning';
    case 'cancelled':
      return 'neutral';
  }
}

/** The Status cell. A run that failed, was cancelled or has no known
 * outcome says so first: it must never read as a green Allowed. A query
 * that passed the gate shows Allowed with how it ended beneath; a refused
 * or held one shows the verdict once. */
export type HistoryState =
  | { kind: 'verdict'; verdict: GateVerdict; detail: string | null }
  | {
      kind: 'ended';
      ending: RunEnding;
      words: string;
      tone: 'danger' | 'warning' | 'neutral';
    };
export function historyState(
  entry: Pick<HistoryEntry, 'status' | 'verdict'>,
): HistoryState {
  const verdict = verdictOfHistory(entry);
  if (verdict)
    return {
      kind: 'verdict',
      verdict,
      detail: entry.status === 'blocked' ? null : runStatusWords(entry.status),
    };
  const ending = entry.status as RunEnding;
  return {
    kind: 'ended',
    ending,
    words: runStatusWords(ending),
    tone: endingTone(ending),
  };
}
