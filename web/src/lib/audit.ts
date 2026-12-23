// What the Audit screen says about the hash chain and about an event, as
// plain functions so the words can be tested without a browser.
import { ApiError } from '../api/errors';
import type {
  AuditEvent,
  AuditIntegrity,
  AuditProblem,
  AuditProblemKind,
  AuditVerification,
} from '../api/types';
import { counted, message } from './utils';

const count = (value: number) => value.toLocaleString('en-US');
const rows = (value: number) =>
  `${count(value)} ${value === 1 ? 'row' : 'rows'}`;

/** What a kind of break is, and what it means for the reader. */
export const PROBLEMS: Record<
  AuditProblemKind,
  { title: string; meaning: string }
> = {
  row_changed: {
    title: 'A sealed event was changed',
    meaning:
      'An audit event, or its link in the chain, no longer has the content it was sealed with. It was changed in the database, outside the gateway.',
  },
  row_missing: {
    title: 'A sealed event was deleted',
    meaning:
      'The chain holds a link for an event that is no longer in the audit log. It was deleted in the database, outside the gateway.',
  },
  row_inserted: {
    title: 'An event was added after the fact',
    meaning:
      'An event sits among sealed events but was never sealed. It was put into the database after the events around it.',
  },
  chain_broken: {
    title: 'The chain itself was changed',
    meaning:
      "A link is missing, moved, added or relabelled as another key's. Events may have been removed or changed together with their links.",
  },
  chain_truncated: {
    title: 'The end of the audit log was removed',
    meaning:
      'This gateway saw a longer chain earlier. The newest events and their links are gone.',
  },
  checkpoint_mismatch: {
    title: 'The chain was rebuilt or relabelled',
    meaning:
      'A link that this gateway saw earlier now has another hash or names another key. It was replaced or relabelled in the database.',
  },
};
/** Where the first problem is, in one sentence. */
export function problemPlace(problem: AuditProblem): string {
  const event =
    problem.seq === null ? '' : `, event number ${count(problem.seq)}`;
  return `First problem at chain position ${count(problem.position)}${event}.`;
}
/** How long sealing has waited, in words; nothing under a minute. */
export function sealingDelay(seconds: number | null): string | null {
  if (seconds === null || seconds < 60) return null;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}
/** How many rows were sealed with a key that is not the current one. */
export const unverifiableRows = (
  segments: AuditIntegrity['verification']['unverifiable'],
) =>
  segments.reduce(
    (total, segment) =>
      total + segment.last_position - segment.first_position + 1,
    0,
  );
export interface IntegrityView {
  state: AuditIntegrity['verification']['status'];
  /** Said before the time of the last check, when there is one. */
  headline: string;
  /** "N rows sealed · M waiting". */
  counts: string;
  /** A sentence under the line: a delay, or rows another key sealed. */
  notes: string[];
  problem: (AuditProblem & { title: string; meaning: string }) | null;
}
/** The integrity line of the Audit screen, in words. */
export function integrityView(integrity: AuditIntegrity): IntegrityView {
  const { verification } = integrity;
  const delay = sealingDelay(integrity.oldest_unsealed_seconds);
  const waiting =
    integrity.unsealed === 0
      ? 'none waiting'
      : `${count(integrity.unsealed)} waiting${delay ? `, the oldest for ${delay}` : ''}`;
  const notes: string[] = [];
  if (delay)
    notes.push(
      'An event is sealed once no older transaction is open on the metadata database. One has been open for a while; until it ends, new events are not protected by the chain.',
    );
  const foreign = unverifiableRows(verification.unverifiable);
  if (verification.status === 'partial')
    notes.push(
      `${rows(foreign)} of ${count(verification.links)} ${foreign === 1 ? 'was' : 'were'} sealed with another master key and cannot be checked with the current one. Check ${foreign === 1 ? 'it' : 'them'} with that key and the verify-audit command.`,
    );
  const problem = verification.problem
    ? {
        ...verification.problem,
        ...(PROBLEMS[verification.problem.kind] ?? {
          title: 'The audit log does not match its chain',
          meaning: verification.problem.message,
        }),
      }
    : null;
  return {
    state: verification.status,
    headline:
      verification.status === 'broken'
        ? 'The audit log was changed outside the gateway'
        : verification.status === 'partial'
          ? 'Nothing wrong where the chain can be checked, up to'
          : verification.status === 'intact'
            ? 'Chain intact up to'
            : 'Not checked yet',
    counts: `${rows(integrity.sealed)} sealed · ${waiting}`,
    notes,
    problem,
  };
}
/** The result of "Verify now", in one sentence. */
export function verificationText(result: AuditVerification): {
  text: string;
  bad: boolean;
} {
  if (result.links === 0 && !result.problem)
    return {
      text: 'Nothing is sealed yet, so there was nothing to check.',
      bad: false,
    };
  const range = `positions ${count(result.from_position)} to ${count(Math.max(result.to_position, result.from_position))}`;
  if (result.problem) {
    const known = PROBLEMS[result.problem.kind];
    return {
      text: `Checked ${range}: ${known?.title ?? result.problem.message}. ${problemPlace(result.problem)}`,
      bad: true,
    };
  }
  if (result.status === 'partial')
    return {
      text: `Checked the newest ${rows(result.links)} (${range}): nothing wrong, but ${rows(result.links - result.verified)} ${result.links - result.verified === 1 ? 'was' : 'were'} sealed with another master key and could not be checked.`,
      bad: false,
    };
  return {
    text: `Checked the newest ${rows(result.links)} (${range}): intact.`,
    bad: false,
  };
}
/** Why a check could not run, said next to the button. */
export function verifyRefusal(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) {
    const wait = (error.details as { retry_after_seconds?: unknown } | null)
      ?.retry_after_seconds;
    return `Too many checks. Try again in ${counted(typeof wait === 'number' ? wait : 60, 'second')}.`;
  }
  return message(error);
}
const LOGIN_STATUS: Record<string, string> = {
  unchecked: 'Not checked',
  ok: 'In sync',
  drift: 'Too open',
  error: 'Could not check',
};
const text = (value: unknown) => (typeof value === 'string' ? value : null);
/** One line that says what an event's details mean, from the fields the
 * gateway really writes. `null` when the action speaks for itself. */
export function auditSummary(
  event: Pick<AuditEvent, 'action' | 'details'>,
): { text: string; blocked?: boolean } | null {
  const details =
    event.details &&
    typeof event.details === 'object' &&
    !Array.isArray(event.details)
      ? (event.details as Record<string, unknown>)
      : {};
  const { action } = event;
  if (action === 'query.execute') {
    const by = details.agent_id ? ' · by an agent' : '';
    // The event is written before the query runs: it says that the query
    // was started or refused, not how it ended. History has the rest.
    return details.status === 'blocked'
      ? { text: `Refused before it ran${by}`, blocked: true }
      : { text: `Started${by} · SQL and result are in History` };
  }
  if (action === 'agent.tool') {
    const tool = text(details.tool) ?? 'tool';
    const outcome = text(details.outcome) ?? 'unknown';
    const task = text(details.task);
    return {
      text: `${tool} · ${outcome === 'ok' ? 'ok' : `refused: ${outcome}`}${task ? ` · ${task}` : ''}`,
    };
  }
  if (action === 'agent_login.status') {
    const name = (value: unknown) =>
      LOGIN_STATUS[String(value)] ?? String(value);
    return { text: `${name(details.from)} → ${name(details.to)}` };
  }
  if (action === 'audit.verify') {
    const from = Number(details.from_position),
      to = Number(details.to_position);
    return {
      text: `Positions ${count(from)} to ${count(Math.max(from, to))} · ${text(details.status) ?? 'unknown'}`,
    };
  }
  // A request that failed is recorded with its method, path and status.
  if (
    /^(POST|PUT|PATCH|DELETE) /.test(action) &&
    typeof details.status === 'number'
  )
    return { text: `Answered with HTTP ${details.status}` };
  return null;
}
/** The actions the gateway writes to the audit log. The server filters by
 * one whole action name; this list offers them as suggestions, with any
 * other name seen in loaded events. */
export const AUDIT_ACTIONS: readonly string[] = [
  'agent.create',
  'agent.delete',
  'agent.pause',
  'agent.resume',
  'agent.token_create',
  'agent.token_revoke',
  'agent.tool',
  'agent.update',
  'agent_login.remove',
  'agent_login.set',
  'agent_login.status',
  'approval.approve',
  'approval.create',
  'approval.execute',
  'approval.executed',
  'approval.expire',
  'approval.failed',
  'approval.preview',
  'approval.reject',
  'approval.withdraw',
  'audit.verify',
  'auth.change_password',
  'auth.login',
  'auth.logout',
  'cluster.create',
  'cluster.delete',
  'cluster.update',
  'discovery.ignore',
  'discovery.import',
  'discovery.scan',
  'discovery.source.create',
  'discovery.source.delete',
  'discovery.source.update',
  'discovery.sync',
  'discovery.unignore',
  'grant.create',
  'grant.delete',
  'policy.update',
  'project.create',
  'project.delete',
  'project.update',
  'query.execute',
  'settings.network',
  'settings.notices',
  'settings.notices.secret',
  'settings.notices.test',
  'user.bootstrap',
  'user.create',
  'user.create_admin',
  'user.delete',
  'user.disable',
  'user.update',
];
/**
 * How the action filter applies. A name chosen from the list (`exact`)
 * goes to the server, which then finds every such event in the whole log.
 * Typed text (`start`) matches the start of the action name,
 * case-insensitively, in the events loaded so far, and the page says so.
 */
export function auditActionFilter({
  exact,
  start,
}: {
  exact?: string | null;
  start?: string | null;
}): {
  server: string | undefined;
  matches: (action: string) => boolean;
  prefix: boolean;
  /** The filter as the field shows it. */
  text: string;
} {
  const name = exact?.trim() ?? '';
  if (name)
    return { server: name, matches: () => true, prefix: false, text: name };
  const text = start?.trim() ?? '';
  const lower = text.toLowerCase();
  return {
    server: undefined,
    matches: (action) => action.toLowerCase().startsWith(lower),
    prefix: !!text,
    text,
  };
}
/** The area an action belongs to, for grouping: the part before its first
 * dot. A failed request is written as its method and path. */
export function actionArea(name: string) {
  return /^[A-Z]+ \//.test(name) ? 'Failed requests' : name.split('.')[0]!;
}
/** The action names to offer: the known ones and any seen in loaded
 * events, once each. */
export function actionNames(seen: readonly string[]) {
  return [...new Set([...AUDIT_ACTIONS, ...seen])];
}
/** What the action filter covers, said beside the count. "All events" and
 * "the whole log" are said only when they are true: nothing is left to
 * load, and the list does not start at a linked page. A chosen actor is
 * named, because the events of the others are not in the list. */
export function actionScope(
  filter: { text: string; prefix: boolean; server?: string },
  list: {
    more: boolean;
    linked: boolean;
    actor: string | null;
    /** A date range is set: the server gave only the events in it. */
    dated?: boolean;
    /** False while the first page loads or after it failed: how far the
     * events go is not known yet. */
    loaded?: boolean;
  },
) {
  const by = list.actor ? ` by ${list.actor}` : '';
  const dates = list.dated ? ' in the date range' : '';
  if (filter.prefix) {
    if (list.loaded === false)
      return ` Actions that start with “${filter.text}”${by}.`;
    const start = ` Actions that start with “${filter.text}”, among`;
    if (list.more)
      return `${start} the loaded events${by} only: load more to look further.`;
    return list.linked
      ? `${start} the loaded events${by} only: this list starts at a linked page, so newer events are not in it.`
      : `${start} all events${by}${dates}.`;
  }
  if (!filter.server) return '';
  const range = list.linked
    ? 'from the linked page on'
    : list.dated
      ? 'from the whole date range'
      : 'from the whole log';
  return ` Only “${filter.text}” events${by}, ${range}.`;
}
/** The names that start with `text`, grouped by area (failed requests
 * last), then by name. */
export function suggestActions(names: readonly string[], text: string) {
  const start = text.trim().toLowerCase();
  const last = (name: string) => actionArea(name) === 'Failed requests';
  return names
    .filter((name) => name.toLowerCase().startsWith(start))
    .sort(
      (a, b) =>
        Number(last(a)) - Number(last(b)) ||
        actionArea(a).localeCompare(actionArea(b)) ||
        a.localeCompare(b),
    );
}

/** Names of the things audit events point at, by id: clusters and agents
 * by name, people by email. */
export type TargetNames = Record<
  'cluster' | 'user' | 'agent',
  Map<string, string>
> & {
  /** People by the email that loaded events about them recorded. */
  recordedUser?: Map<string, string>;
};
/** The email each person's loaded events recorded, by id. The server
 * records it on every event about a person (older events recorded it only
 * on `user.delete`), so a deleted person is still named. */
export function recordedEmails(
  events: readonly Pick<AuditEvent, 'target_type' | 'target_id' | 'details'>[],
) {
  const emails = new Map<string, string>();
  for (const event of events) {
    const email = (event.details as Record<string, unknown> | null)?.email;
    if (
      event.target_type === 'user' &&
      event.target_id &&
      typeof email === 'string'
    )
      emails.set(event.target_id, email);
  }
  return emails;
}
/** What an event acted on, as the audit log shows it: a name where one is
 * known, linked to its page; otherwise the kind and a short id. The full id
 * is always the `title`. */
export function auditTarget(
  event: Pick<AuditEvent, 'target_type' | 'target_id' | 'details'>,
  names: TargetNames,
): { label: string; href?: string; title?: string } {
  const type = event.target_type ?? '';
  const id = event.target_id;
  const kind = type
    ? (type.charAt(0).toUpperCase() + type.slice(1)).replace('_', ' ')
    : '';
  if (!id) return { label: kind || '—' };
  const short = id.slice(0, 8);
  const details = (event.details ?? {}) as Record<string, unknown>;
  switch (type) {
    // The agent login and the policy belong to a cluster: their target is
    // the cluster's id.
    case 'cluster':
    case 'agent_login':
    case 'policy': {
      const name = names.cluster.get(id);
      return {
        label: name
          ? type === 'cluster'
            ? name
            : `${kind} of ${name}`
          : `${kind} ${short}`,
        href: name ? `/clusters/${id}` : undefined,
        title: id,
      };
    }
    case 'agent': {
      const name = names.agent.get(id);
      // A deleted agent is known by the name its events recorded.
      const recorded = typeof details.name === 'string' ? details.name : null;
      return name
        ? { label: name, href: `/agents?agent=${id}`, title: id }
        : { label: recorded ?? `Agent ${short}`, title: id };
    }
    case 'approval':
      return {
        label: `Request ${short}`,
        href: `/approvals?id=${id}`,
        title: id,
      };
    case 'user': {
      const email = names.user.get(id);
      // A deleted user is known by the email its events recorded: this
      // one's, or another loaded one's (older events recorded none).
      const recorded =
        typeof details.email === 'string'
          ? details.email
          : names.recordedUser?.get(id);
      if (!email && recorded) return { label: recorded, title: id };
      return {
        label: email ?? `User ${short}`,
        href: email ? '/users' : undefined,
        title: id,
      };
    }
    default:
      return { label: kind ? `${kind} ${short}` : short, title: id };
  }
}
