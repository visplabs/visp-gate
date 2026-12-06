import type { Engine, Policy } from '../api/types';
import { counted } from './utils';
/** Defaults mirror vda-server Policy::for_environment, including empty protection lists. */
export function environmentPolicy(environment: string): Policy {
  const production = environment === 'production';
  return {
    max_rows: production ? 1000 : 5000,
    statement_timeout_ms: production ? 15000 : 60000,
    lock_timeout_ms: 2000,
    max_cost: null,
    max_concurrent_queries: 4,
    allow_writes: !production,
    require_approval_for_writes: true,
    max_affected_rows: 1000,
    allow_ddl: false,
    route_reads_to_replica: true,
    masked_columns: [],
    blocked_tables: [],
    allowed_cidrs: [],
  };
}
/** Preserve millisecond precision and reject values the server cannot represent. */
export function millisecondsFromSeconds(value: string): number {
  const ms = Number(value) * 1000;
  return value.trim() &&
    Number.isFinite(ms) &&
    Number.isInteger(ms) &&
    ms >= 100 &&
    ms <= 600000
    ? ms
    : NaN;
}
export function policySummary(policy: Policy, engine?: Engine): string {
  const writes = !policy.allow_writes
    ? 'Writes are blocked.'
    : policy.require_approval_for_writes
      ? "Writes need a second person's approval."
      : 'Writes can run without approval.';
  // On MySQL the guard refuses every schema change, whatever the policy.
  const ddl =
    engine === 'mysql'
      ? 'Schema changes never run on MySQL.'
      : `DDL is ${policy.allow_ddl ? 'allowed' : 'blocked'}.`;
  return `Reads return at most ${counted(policy.max_rows, 'row')}. ${writes} ${ddl}`;
}
/** The words for each setting, as the policy page labels it. */
export const POLICY_LABELS: Record<keyof Policy, string> = {
  max_rows: 'Maximum result rows',
  statement_timeout_ms: 'Statement timeout',
  lock_timeout_ms: 'Lock timeout',
  max_cost: 'Maximum EXPLAIN cost',
  max_concurrent_queries: 'Concurrent queries per node',
  allow_writes: 'Allow writes',
  require_approval_for_writes: 'Require approval for writes',
  max_affected_rows: 'Maximum affected rows',
  allow_ddl: 'Allow DDL',
  route_reads_to_replica: 'Route reads to a healthy replica',
  masked_columns: 'Masked columns',
  blocked_tables: 'Blocked tables',
  allowed_cidrs: 'Allowed CIDRs',
};
const wholeIn = (value: number, low: number, high: number) =>
  Number.isInteger(value) && value >= low && value <= high;
/** What is wrong with one numeric setting of a draft policy, in words;
 * null when it can be saved. */
export function policyFieldError(
  draft: Policy,
  key: keyof Policy,
): string | null {
  switch (key) {
    case 'max_rows':
    case 'max_affected_rows':
      return wholeIn(draft[key], 1, 100000)
        ? null
        : 'Enter a whole number from 1 to 100,000.';
    case 'statement_timeout_ms':
      return wholeIn(draft[key], 100, 600000) ? null : SECONDS;
    case 'lock_timeout_ms':
      return !wholeIn(draft[key], 100, 600000)
        ? SECONDS
        : draft.lock_timeout_ms > draft.statement_timeout_ms
          ? 'Make it no longer than the statement timeout.'
          : null;
    case 'max_concurrent_queries':
      return wholeIn(draft[key], 1, 64)
        ? null
        : 'Enter a whole number from 1 to 64.';
    case 'max_cost':
      return draft.max_cost === null ||
        (Number.isFinite(draft.max_cost) && draft.max_cost > 0)
        ? null
        : 'Enter a cost above 0, or leave it empty.';
    case 'masked_columns':
    case 'blocked_tables':
      return draft[key].length > MAX_PATTERNS
        ? `Keep it to ${MAX_PATTERNS} patterns or fewer.`
        : draft[key].some((pattern) => !patternFits(pattern))
          ? `Keep each pattern to ${MAX_PATTERN_BYTES} bytes or fewer.`
          : null;
    default:
      return null;
  }
}
/** The server's limits on a list of patterns (vda-core Policy::validate). */
const MAX_PATTERNS = 128,
  MAX_PATTERN_BYTES = 256;
/** A pattern the server takes: not empty, at most 256 bytes of UTF-8. */
export const patternFits = (pattern: string) =>
  pattern.length > 0 &&
  new TextEncoder().encode(pattern).length <= MAX_PATTERN_BYTES;
// A time is kept in whole milliseconds: more than three decimals is refused.
const SECONDS =
  'Enter 0.1 to 600 seconds, to the millisecond (at most three decimals).';
