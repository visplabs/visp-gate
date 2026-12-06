// Why a query from the console did not give a result, and what can help.
import { ApiError } from '../api/errors';

/** What a failure panel offers, in this order (the first is the one that
 * helps most). Each does something the person can see:
 * - `edit`: puts the caret in the SQL editor;
 * - `schema`: opens the schema panel (or, when it is open, its search);
 * - `run`: runs the same SQL again;
 * - `health`: opens the cluster's health;
 * - `history`: opens History, which says whether the query ran;
 * - `check`: checks the SQL again in the pre-flight bar;
 * - `approval`: asks for approval. */
export type FailureAction =
  'edit' | 'schema' | 'run' | 'health' | 'history' | 'check' | 'approval';

export type QueryFailure = {
  /** `failed`: the database or the gateway could not answer; `cancelled`:
   * a person stopped it; `unknown`: nobody can tell whether it ran;
   * `blocked` and `held`: the guard decided, nothing failed. */
  kind: 'failed' | 'cancelled' | 'unknown' | 'blocked' | 'held';
  /** What happened, in a few words. */
  title: string;
  /** The database's or the gateway's own words when they add something to
   * the title; null when they would only repeat it. */
  detail: string | null;
  /** What to do about it. */
  hint: string;
  actions: FailureAction[];
};

/**
 * The fixed messages the gateway sends with `upstream` (HTTP 502). All text
 * matching of gateway messages lives here. Keep it in step with
 * `From<ConnectorError> for ApiError` in crates/vda-core/src/error.rs and
 * the hidden database message in crates/vda-core/src/query.rs. When the
 * server sends a machine-readable reason (`details.reason`), match that
 * instead and drop this text matching.
 */
const UPSTREAM = {
  cancelled: 'Query cancelled',
  timedOut: 'Query timed out',
  unavailable: 'Target database unavailable',
  noCost: 'Query cost could not be determined',
  /** "Affected row limit exceeded; transaction rolled back" */
  tooManyRows: /^Affected row limit exceeded\b/,
  /** 0.2.4 and before: "Query failed (details hidden because the query touches masked
   * data)". Later: "Query failed. The database's message is hidden because
   * it could contain values from masked columns. Errors about names and
   * syntax are shown, …". */
  hidden:
    /^Query failed\s*(?:\(\s*details hidden\b|[.:]\s*The database['’]s message is hidden\b)/i,
  /** The later wording: names and syntax errors are not hidden. */
  namesShown: /\bnames and syntax are shown\b/i,
} as const;

/** The guard's fixed refusal (`query_denied` in crates/vda-core/src/query.rs).
 * It says nothing the title does not; the reason is in its details. */
const DENIED = 'Query denied by policy';
/** The blocking issue of a refusal: its details are the analysis. */
function blockReason(details: unknown): string | null {
  const issues = (details as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return null;
  const issue = issues.find(
    (item): item is { message: string } =>
      typeof item === 'object' &&
      item !== null &&
      (item as { severity?: unknown }).severity === 'block' &&
      typeof (item as { message?: unknown }).message === 'string',
  );
  return issue?.message ?? null;
}

/** The gateway hid the database's message because it could carry values
 * from masked columns. */
export function isHiddenDatabaseMessage(message: string): boolean {
  return UPSTREAM.hidden.test(message.trim());
}

const failed = (
  title: string,
  hint: string,
  actions: FailureAction[],
  detail: string | null = null,
): QueryFailure => ({ kind: 'failed', title, detail, hint, actions });

const TOO_SLOW =
  'Add filters on indexed columns, a LIMIT, or aggregate less, then run it again.';

/** A database message: hidden, one of the gateway's fixed ones, or the
 * database's own. */
function upstream(message: string): QueryFailure {
  const text = message.trim();
  if (text === UPSTREAM.cancelled)
    return {
      kind: 'cancelled',
      title: 'The query was cancelled',
      detail: null,
      hint: 'It was stopped before it finished, so there are no rows to show.',
      actions: ['run'],
    };
  if (text === UPSTREAM.timedOut)
    return failed(
      'The query ran longer than the policy allows',
      `The database stopped it at the statement time limit. ${TOO_SLOW}`,
      ['edit', 'run'],
    );
  if (UPSTREAM.tooManyRows.test(text))
    return failed(
      'It would change more rows than the policy allows',
      'Nothing was written: the change was rolled back. Narrow it with a WHERE clause.',
      ['edit'],
    );
  if (text === UPSTREAM.unavailable)
    return failed(
      'The database could not be reached',
      // The gateway also says this when it has no free connection to it.
      'The gateway could not reach it or get a free connection to it. Check its health, then run the query again.',
      ['run', 'health'],
    );
  if (text === UPSTREAM.noCost)
    return failed(
      'The database could not estimate the cost',
      'The policy needs a cost estimate before this query runs. Run it again; if this keeps happening, simplify the query.',
      ['run', 'edit'],
    );
  if (isHiddenDatabaseMessage(text))
    return failed(
      'The database refused the query',
      UPSTREAM.namesShown.test(text)
        ? 'Its message is hidden to protect masked values. Names and syntax are not the problem, so look at the values: type conversions, comparisons and constraints.'
        : 'Its message is hidden to protect masked values. Look at the values: type conversions, comparisons and constraints.',
      ['edit'],
    );
  return failed(
    'The database refused the query',
    'Correct the SQL using the message above, then run it again.',
    ['edit', 'schema'],
    text || null,
  );
}

/** A failed run in words, from the gateway's answer (`error.code`, HTTP
 * status and message). */
export function queryFailure(error: unknown): QueryFailure {
  if (!(error instanceof ApiError))
    // No answer at all: the request may or may not have reached the gateway.
    return {
      kind: 'unknown',
      title: 'No answer from the gateway',
      detail: null,
      hint: 'The connection was lost, so it is not known whether the query ran. History shows whether it did; check there before you run it again.',
      actions: ['history', 'run'],
    };
  const { code, status, message } = error;
  switch (code) {
    case 'upstream':
      return upstream(message);
    case 'query_denied':
      return {
        kind: 'blocked',
        title: 'The guard blocked this query',
        detail:
          blockReason(error.details) ??
          (message && message !== DENIED ? message : null),
        hint: 'The policy or the SQL changed since the last check. Check it again to see why.',
        actions: ['check'],
      };
    case 'cost_exceeded':
      return {
        kind: 'blocked',
        title: 'It would cost more than the policy allows',
        detail: null,
        hint: 'The database estimates this query as too expensive, so it did not run. Add filters on indexed columns, select fewer rows, or aggregate less.',
        actions: ['edit'],
      };
    case 'approval_required':
      return {
        kind: 'held',
        title: 'This query needs approval',
        detail: null,
        hint: 'A person must approve it before it runs. Ask for approval, and say why.',
        actions: ['approval'],
      };
    case 'forbidden':
      return failed(
        'You do not have access to run this',
        'Your access to this database does not allow it. Ask an administrator of this cluster.',
        [],
        message && message !== 'Access denied' ? message : null,
      );
    case 'busy':
      return failed(
        'This database is busy',
        'Too many queries are running on it through the gateway. Wait a moment, then run it again.',
        ['run'],
      );
    case 'rate_limited':
      return failed(
        'Too many requests',
        'The gateway asks you to slow down. Wait a moment, then run it again.',
        ['run'],
      );
    case 'timeout':
      // The gateway's request time limit (504), not the database's.
      return {
        kind: 'unknown',
        title: 'The gateway stopped waiting for an answer',
        detail: null,
        hint: 'The request took longer than the gateway allows. History shows whether the query ran. Make it faster before you run it again.',
        actions: ['history', 'edit'],
      };
    case 'credentials_unreadable':
      return failed(
        'The gateway cannot use this cluster’s stored password',
        'An administrator must fix this; running it again will not help.',
        [],
        message || null,
      );
  }
  if (status >= 500 || status === 0)
    return failed(
      'The gateway could not finish the request',
      'This is a problem in the gateway, not in your SQL. Run it again in a moment; if it keeps failing, tell an administrator.',
      ['run', 'history'],
    );
  if (code === 'validation')
    return failed(
      'The gateway did not accept the SQL',
      'Correct what the message says, then run it again.',
      ['edit'],
      message || null,
    );
  // Any other refusal (not_found, conflict, an unknown 4xx) is not about the
  // SQL: say what the gateway said, and nothing more.
  return failed(
    'The gateway did not run the query',
    'This is not about your SQL. Reload the page; if it happens again, tell an administrator.',
    [],
    message || null,
  );
}
