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
 * - `approval`: asks for approval;
 * - `policy`: opens the cluster's policy (what it masks and blocks). */
export type FailureAction =
  | 'edit'
  | 'schema'
  | 'run'
  | 'health'
  | 'history'
  | 'check'
  | 'approval'
  | 'policy';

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
 * the hidden database message in crates/vda-core/src/query.rs. A gateway
 * that sends `details.reason` (docs/API.md, the table of reasons) is read by
 * that word instead; these texts are matched only for an answer without one.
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

const HIDDEN_WHY =
  'The database’s message was hidden to protect masked values: it could contain values from masked columns.';
const TOO_SLOW =
  'Add filters on indexed columns, a LIMIT, or aggregate less, then run it again.';

/** Why a statement failed, as `details.reason` says it (docs/API.md).
 * `other` is a word this console does not know yet (a newer gateway): the
 * message is shown, and nothing is said about the SQL. */
type Reason =
  | 'other'
  | 'database'
  | 'lock_timeout'
  | 'hidden'
  | 'timeout'
  | 'cancelled'
  | 'affected_row_limit'
  | 'unavailable'
  | 'cost_unknown';
const REASONS: readonly string[] = [
  'database',
  'lock_timeout',
  'hidden',
  'timeout',
  'cancelled',
  'affected_row_limit',
  'unavailable',
  'cost_unknown',
];
/** The reason the gateway sent; undefined when it sent none (an older
 * gateway), so the message must be read instead. A word this console does
 * not know is `other`, never read from the message. */
function reasonOf(details: unknown): Reason | undefined {
  const reason = (details as { reason?: unknown } | null)?.reason;
  if (typeof reason !== 'string') return undefined;
  return REASONS.includes(reason) ? (reason as Reason) : 'other';
}
/** The database refused the gateway's login: a refused password or
 * account, in PostgreSQL's and MySQL's own phrases (never a single word,
 * which a table such as "login_events" could hold). */
const REFUSED_LOGIN =
  /password authentication failed|authentication failed for user|access denied for user|is not permitted to log in|no pg_hba\.conf entry|password is required|account is locked/i;
/** The reason an answer without `details.reason` stands for, from the
 * gateway's fixed texts. */
function reasonOfText(text: string): Reason {
  if (text === UPSTREAM.cancelled) return 'cancelled';
  if (text === UPSTREAM.timedOut) return 'timeout';
  if (UPSTREAM.tooManyRows.test(text)) return 'affected_row_limit';
  if (text === UPSTREAM.unavailable) return 'unavailable';
  if (text === UPSTREAM.noCost) return 'cost_unknown';
  if (isHiddenDatabaseMessage(text)) return 'hidden';
  return 'database';
}

/** A failed statement (`upstream`): what happened, from its reason, with
 * the database's own words only where they add something. */
function upstream(message: string, given: Reason | undefined): QueryFailure {
  const text = message.trim();
  switch (given ?? reasonOfText(text)) {
    case 'cancelled':
      return {
        kind: 'cancelled',
        title: 'The query was cancelled',
        detail: null,
        hint: 'It was stopped before it finished, so there are no rows to show.',
        actions: ['run'],
      };
    case 'timeout':
      return failed(
        'The query ran longer than the policy allows',
        `The database stopped it at the statement time limit. ${TOO_SLOW}`,
        ['edit', 'run'],
      );
    case 'affected_row_limit':
      return failed(
        'It would change more rows than the policy allows',
        'Nothing was written: the change was rolled back. Narrow it with a WHERE clause.',
        ['edit'],
      );
    case 'lock_timeout':
      return failed(
        'Another session holds these rows',
        'Nothing changed: the statement waited for a lock until the lock timeout ended it. Run it again shortly.',
        ['run'],
      );
    case 'unavailable':
      // The gateway's fixed text, or the database's own words when it
      // refused the gateway's login (a wrong stored password).
      return text && text !== UPSTREAM.unavailable
        ? failed(
            'The database could not be reached',
            REFUSED_LOGIN.test(text)
              ? 'The database refused the gateway’s connection. Check its health; if it keeps refusing, an administrator of this cluster must check its stored login.'
              : 'The database refused the gateway’s connection. Check its health, then run the query again.',
            ['run', 'health'],
            text,
          )
        : failed(
            'The database could not be reached',
            // The gateway also says this when it has no free connection to it.
            'The gateway could not reach it or get a free connection to it. Check its health, then run the query again.',
            ['run', 'health'],
          );
    case 'cost_unknown':
      return failed(
        'The database could not estimate the cost',
        'The policy needs a cost estimate before this query runs. Run it again; if this keeps happening, simplify the query.',
        ['run', 'edit'],
      );
    case 'hidden':
      // The gateway hides it whenever the statement touches a masked column;
      // its answer does not say which rule or column, so neither does this.
      return failed(
        'The database refused the query',
        // Only an older gateway's message says nothing about names.
        isHiddenDatabaseMessage(text) && !UPSTREAM.namesShown.test(text)
          ? `${HIDDEN_WHY} Look at the values: type conversions, comparisons and constraints.`
          : `${HIDDEN_WHY} Names and syntax are not the problem, so look at the values: type conversions, comparisons and constraints.`,
        ['edit', 'policy'],
      );
    case 'other':
      return failed(
        'The query failed',
        text
          ? 'The gateway gave a reason this console does not know. Its message is above. Run the query again, or check the database’s health.'
          : 'The gateway gave a reason this console does not know, and no message. Run the query again, or check the database’s health.',
        ['run', 'health'],
        text || null,
      );
    case 'database':
      return failed(
        'The database refused the query',
        'Correct the SQL using the message above, then run it again.',
        ['edit', 'schema'],
        text || null,
      );
  }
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
      return upstream(message, reasonOf(error.details));
    case 'outcome_unknown':
      // The COMMIT was sent and not confirmed: the write may be there.
      return {
        kind: 'unknown',
        title: 'Write outcome unknown',
        detail: message || null,
        hint: 'The write may or may not have been saved. Look at the data in the database before you run it again.',
        actions: [],
      };
    case 'approved_above_limit':
      // An approved write, run after the row limit went below its count.
      return failed(
        'The row limit was lowered after the approval',
        'Nothing ran. The request is used up: once the limit allows it, ask again.',
        [],
        message || null,
      );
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
