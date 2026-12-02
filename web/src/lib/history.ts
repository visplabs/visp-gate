// Query history rows in words: what the gate decided, how each run ended,
// and the rows as a CSV file.
import type { HistoryEntry } from '../api/types';
import { verdictOfHistory, type GateVerdict } from './verdict';
import { csvCell } from './utils';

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

const VERDICT_WORDS: Record<HistoryEntry['verdict'], string> = {
  allow: 'Allowed',
  requires_approval: 'Needs approval',
  deny: 'Blocked',
};

/** The loaded rows as CSV, with what the gate decided, how the run ended,
 * the error, and the agent and task when an agent ran it. */
export function historyCsv(
  items: HistoryEntry[],
  agentName: (id: string) => string | undefined,
): string {
  // The agent in two columns with one meaning each: its id when an agent
  // ran the row, and its name when it is known (empty, never an id).
  const header = [
    'id',
    'cluster',
    'user',
    'agent_id',
    'agent_name',
    'task',
    'sql',
    'verdict',
    'status',
    'error',
    'rows',
    'duration_ms',
    'created_at',
  ];
  const rows = items.map((entry) => [
    entry.id,
    entry.cluster_name,
    entry.user_email,
    entry.agent_id ?? '',
    entry.agent_id ? (agentName(entry.agent_id) ?? '') : '',
    entry.task ?? '',
    entry.sql,
    VERDICT_WORDS[entry.verdict],
    runStatusWords(entry.status),
    entry.error ?? '',
    entry.row_count,
    entry.elapsed_ms,
    entry.created_at,
  ]);
  return [header, ...rows]
    .map((row) => row.map(csvCell).join(','))
    .join('\r\n');
}
