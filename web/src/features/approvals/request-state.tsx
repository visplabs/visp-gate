import type { Approval } from '../../api/types';
import { Badge, VerdictChip } from '../../components/ui';
import { APPROVED_NOT_RUN } from '../../lib/verdict';

const statusTone: Record<Approval['status'], string> = {
  pending: 'warning',
  approved: 'success',
  executed: 'success',
  failed: 'danger',
  executing: 'info',
  // None is a risk: the request simply will not run.
  rejected: 'neutral',
  withdrawn: 'neutral',
  expired: 'neutral',
};
/** Statuses whose bare word would mislead: approved has not run yet. */
const statusWords: Partial<Record<Approval['status'], string>> = {
  approved: APPROVED_NOT_RUN,
  executing: 'Running',
  executed: 'Ran',
};
/** The status of a request in words: for states that are not a verdict
 * (approved and running: nothing has run yet; and endings without one). */
export function ApprovalBadge({
  status,
  label,
}: {
  status: Approval['status'];
  /** Longer words for the same status, such as "Rejected by a person". */
  label?: string;
}) {
  return (
    <Badge variant="status" tone={statusTone[status]}>
      {label ?? statusWords[status] ?? status}
    </Badge>
  );
}

/** Where a request stands. Only a pending request shows the gate's verdict
 * (Held); after that the words are the request's own outcome (Rejected by a
 * person, Ran, Withdrawn, Expired), never the guard's Blocked or Allowed. */
export function RequestState({
  status,
  size = 'sm',
}: {
  status: Approval['status'];
  size?: 'sm' | 'md';
}) {
  return status === 'pending' ? (
    <VerdictChip verdict="held" size={size} />
  ) : (
    <ApprovalBadge status={status} />
  );
}
