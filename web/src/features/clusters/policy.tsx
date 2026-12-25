import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { Cluster, Policy } from '../../api/types';
import { useAction, useResource } from '../../lib/query';
import {
  Button,
  ChipInput,
  Confirm,
  ErrorPanel,
  FormError,
  Skeleton,
  Switch,
} from '../../components/ui';
import { counted, isCidr } from '../../lib/utils';
import {
  POLICY_LABELS,
  patternFits,
  environmentPolicy,
  millisecondsFromSeconds,
  policyFieldError,
  policySummary,
} from '../../lib/policy';
import { UnsavedChangesGuard } from '../../components/unsaved-guard';
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
export function PolicyPage({ cluster }: { cluster: Cluster }) {
  const query = useResource<Policy>(`/clusters/${cluster.id}/policy`);
  return query.isPending ? (
    <Skeleton />
  ) : query.error ? (
    <ErrorPanel error={query.error} retry={() => void query.refetch()} />
  ) : (
    <PolicyForm cluster={cluster} original={query.data} />
  );
}
function PolicyForm({
  cluster,
  original,
}: {
  cluster: Cluster;
  original: Policy;
}) {
  const [draft, setDraft] = useState(original),
    [baseline, setBaseline] = useState(original),
    [confirm, setConfirm] = useState(false);
  // The server policy changed under us (save, or another administrator).
  // Adopt it silently unless that would discard unsaved edits.
  const serverChanged = !same(original, baseline);
  if (serverChanged && (same(draft, baseline) || same(draft, original))) {
    setBaseline(original);
    setDraft(original);
  }
  const stale =
    serverChanged && !same(draft, baseline) && !same(draft, original);
  const save = useAction('Safety policy saved'),
    admin = cluster.my_access === 'admin';
  const defaults = environmentPolicy(cluster.environment);
  const update = (values: Partial<Policy>) =>
    setDraft((draft) => ({ ...draft, ...values }));
  const diff = useMemo(
    () =>
      (Object.keys(baseline) as (keyof Policy)[]).filter(
        (key) => !same(baseline[key], draft[key]),
      ),
    [baseline, draft],
  );
  const customized = (
    key: keyof Policy,
    buttonText: string,
    ariaLabel?: string,
  ) =>
    !same(draft[key], defaults[key]) && (
      <div className="policy-reset">
        <span>Customized</span>
        {admin && (
          <Button
            variant="ghost"
            size="small"
            aria-label={ariaLabel}
            onClick={() => update({ [key]: defaults[key] })}
          >
            {buttonText}
          </Button>
        )}
      </div>
    );
  const row = (
    key: keyof Policy,
    label: string,
    help: string,
    control: ReactNode,
    labelFor?: string,
  ) => (
    <div key={key} className="policy-row">
      <div>
        {labelFor ? (
          <label htmlFor={labelFor}>{label}</label>
        ) : (
          <span>{label}</span>
        )}
        <small>{help}</small>
        {customized(key, 'Reset to default', `Reset to default: ${label}`)}
      </div>
      <div className="policy-control">{control}</div>
    </div>
  );
  const numeric = (
    key: keyof Policy,
    label: string,
    help: string,
    unit: string,
    optional = false,
  ) => {
    const seconds = key.endsWith('_ms');
    const error = admin ? policyFieldError(draft, key) : null;
    return row(
      key,
      label,
      help,
      <>
        <input
          id={`policy-${key}`}
          aria-invalid={!!error || undefined}
          aria-describedby={error ? `policy-${key}-error` : undefined}
          type="number"
          min={optional ? 0.001 : seconds ? 0.1 : 1}
          max={
            seconds
              ? 600
              : key === 'max_rows' || key === 'max_affected_rows'
                ? 100000
                : key === 'max_concurrent_queries'
                  ? 64
                  : undefined
          }
          step={seconds ? 0.001 : optional ? 'any' : 1}
          disabled={!admin}
          value={
            draft[key] === null || !Number.isFinite(Number(draft[key]))
              ? ''
              : Number(draft[key]) / (seconds ? 1000 : 1)
          }
          onChange={(event) =>
            update({
              [key]:
                event.target.value === '' && optional
                  ? null
                  : seconds
                    ? millisecondsFromSeconds(event.target.value)
                    : event.target.value === ''
                      ? NaN
                      : Number(event.target.value),
            })
          }
        />
        <span>{unit}</span>
        {error && (
          <div className="policy-error">
            <FormError id={`policy-${key}-error`}>{error}</FormError>
          </div>
        )}
      </>,
      `policy-${key}`,
    );
  };
  const toggle = (key: keyof Policy, label: string, help: string) =>
    row(
      key,
      label,
      help,
      <Switch
        label={label}
        checked={draft[key] === true}
        disabled={!admin}
        onChange={(checked) => update({ [key]: checked })}
      />,
    );
  const patterns = (
    key: 'masked_columns' | 'blocked_tables' | 'allowed_cidrs',
    label: string,
    help: string,
  ) => {
    const error = !admin
      ? null
      : key === 'allowed_cidrs' && !draft[key].every(isCidr)
        ? 'Use address ranges in CIDR form, such as 10.0.0.0/8: change or remove the marked ones.'
        : policyFieldError(draft, key);
    return (
      <div key={key} className="policy-patterns">
        <ChipInput
          label={label}
          value={draft[key]}
          onChange={(value) => update({ [key]: value })}
          validate={key === 'allowed_cidrs' ? isCidr : patternFits}
          help={help}
          invalid={!!error}
          describedBy={error ? `policy-${key}-error` : undefined}
        />
        {error && <FormError id={`policy-${key}-error`}>{error}</FormError>}
        {customized(key, `Reset ${label.toLowerCase()} to default`)}
      </div>
    );
  };
  const invalid =
    (Object.keys(draft) as (keyof Policy)[]).some(
      (key) => policyFieldError(draft, key) !== null,
    ) || draft.allowed_cidrs.some((cidr) => !isCidr(cidr));
  const dirty = admin && diff.length > 0;
  const page = useRef<HTMLDivElement>(null);
  // "Fix the marked values first" says what; this says where: the first
  // marked value takes the focus, in the middle of the screen so that
  // neither the top bar nor the save bar covers it.
  const review = () => {
    if (!invalid) return setConfirm(true);
    const field = page.current?.querySelector<HTMLElement>(
      '[aria-invalid="true"]',
    );
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'center' });
  };
  return (
    <div className="policy-page" ref={page}>
      <div className="section-heading">
        <h2>Safety policy</h2>
        {admin && !diff.length && (
          <Button variant="ghost" size="small" onClick={() => setConfirm(true)}>
            Save reviewed policy
          </Button>
        )}
      </div>
      <p className="policy-summary">
        {/* A value that cannot be saved is not summarised ("0 rows"). */}
        {policySummary(invalid ? baseline : draft, cluster.engine)}
      </p>
      {stale && (
        <div className="callout warning" role="status">
          <span>
            This policy was changed elsewhere. Saving will overwrite those
            changes.
          </span>
          <Button
            size="small"
            onClick={() => {
              setBaseline(original);
              setDraft(original);
            }}
          >
            Load latest policy
          </Button>
        </div>
      )}
      {!admin && (
        <p className="muted">You have read-only access to this policy.</p>
      )}
      <fieldset disabled={!admin}>
        <section className="settings-section">
          <h3>Read limits</h3>
          {numeric(
            'max_rows',
            POLICY_LABELS.max_rows,
            'The gateway caps each read result.',
            'rows',
          )}
          {numeric(
            'statement_timeout_ms',
            POLICY_LABELS.statement_timeout_ms,
            'Cancel a query that exceeds this time.',
            'seconds',
          )}
          {numeric(
            'lock_timeout_ms',
            POLICY_LABELS.lock_timeout_ms,
            'Stop waiting for a lock before the statement timeout.',
            'seconds',
          )}
          {numeric(
            'max_cost',
            POLICY_LABELS.max_cost,
            'Leave blank to disable the read cost gate.',
            'cost',
            true,
          )}
          {numeric(
            'max_concurrent_queries',
            POLICY_LABELS.max_concurrent_queries,
            'Limit simultaneous upstream queries.',
            'queries',
          )}
        </section>
        <section className="settings-section">
          <h3>Writes</h3>
          {toggle(
            'allow_writes',
            POLICY_LABELS.allow_writes,
            'Enable data changes on this cluster.',
          )}
          {toggle(
            'require_approval_for_writes',
            POLICY_LABELS.require_approval_for_writes,
            'A second person must review each write.',
          )}
          {toggle(
            'allow_ddl',
            POLICY_LABELS.allow_ddl,
            cluster.engine === 'mysql'
              ? 'Schema changes never run through the gateway on MySQL, whatever this says. Use a migration tool.'
              : 'Permit changes to database structure.',
          )}
          {numeric(
            'max_affected_rows',
            POLICY_LABELS.max_affected_rows,
            'Roll back writes that exceed this limit.',
            'rows',
          )}
          {cluster.environment === 'production' && draft.allow_writes && (
            <p className="callout warning">
              Writes are enabled on Production. Check grants, affected-row
              limits, and approval requirements before saving.
            </p>
          )}
        </section>
        <section className="settings-section">
          <h3>Routing</h3>
          {toggle(
            'route_reads_to_replica',
            POLICY_LABELS.route_reads_to_replica,
            'Use an available read replica for read queries.',
          )}
        </section>
        <section className="settings-section">
          <h3>Data protection</h3>
          {patterns(
            'masked_columns',
            POLICY_LABELS.masked_columns,
            'Patterns: email, users.ssn, *.password*',
          )}
          {patterns(
            'blocked_tables',
            POLICY_LABELS.blocked_tables,
            'Patterns: secrets.*, audit_trail',
          )}
        </section>
        <section className="settings-section">
          <h3>Network</h3>
          {patterns(
            'allowed_cidrs',
            POLICY_LABELS.allowed_cidrs,
            'These CIDRs intersect with the organization allowlist. Empty uses the organization rule.',
          )}
        </section>
      </fieldset>
      <UnsavedChangesGuard when={dirty} what="policy changes" />
      {dirty && (
        <div className="save-bar">
          <span id="policy-save-state">
            {counted(diff.length, 'unsaved change')}
            {invalid ? ' · Fix the marked values first' : ''}
          </span>
          <div className="inline">
            <Button onClick={() => setDraft(baseline)}>Discard changes</Button>
            {/* Not disabled while a value is wrong: a disabled button
                cannot say where, and takes no focus. */}
            <Button
              variant="primary"
              aria-describedby={invalid ? 'policy-save-state' : undefined}
              onClick={review}
            >
              Review changes
            </Button>
          </div>
        </div>
      )}
      <Confirm
        open={confirm}
        onOpenChange={setConfirm}
        title={diff.length ? 'Save policy changes?' : 'Save reviewed policy?'}
        confirmLabel="Save policy"
        busyLabel="Saving…"
        description={
          diff.length
            ? `${diff.length === 1 ? 'This change takes' : `These ${diff.length} changes take`} effect for new queries on ${cluster.name}.`
            : `Record your review of the current safety policy on ${cluster.name}.`
        }
        busy={save.isPending}
        onConfirm={() =>
          save.mutate(
            {
              path: `/clusters/${cluster.id}/policy`,
              method: 'PUT',
              body: draft,
            },
            {
              onSuccess: () => {
                // Saved: nothing is unsaved now, before the page reads the
                // policy again, so the next click is not held.
                setBaseline(draft);
                setConfirm(false);
              },
            },
          )
        }
      >
        <div className="policy-diff">
          {diff.map((key) => (
            <div key={key}>
              <strong>{POLICY_LABELS[key]}</strong>
              <span className="policy-diff-values">
                <span className="sr-only">from </span>
                <del>{displayPolicyValue(key, baseline[key])}</del>
                <span aria-hidden="true"> → </span>
                <span className="sr-only"> to </span>
                <ins>{displayPolicyValue(key, draft[key])}</ins>
              </span>
            </div>
          ))}
        </div>
      </Confirm>
    </div>
  );
}

function displayPolicyValue(
  key: keyof Policy,
  value: Policy[keyof Policy],
): string {
  if (key.endsWith('_ms') && typeof value === 'number')
    return counted(value / 1000, 'second');
  if (typeof value === 'number' && Number.isFinite(value))
    return key === 'max_rows' || key === 'max_affected_rows'
      ? counted(value, 'row')
      : key === 'max_concurrent_queries'
        ? counted(value, 'query', 'queries')
        : value.toLocaleString('en-US');
  if (Array.isArray(value)) return value.join(', ') || 'None';
  return value === null
    ? 'Not set'
    : typeof value === 'boolean'
      ? value
        ? 'Yes'
        : 'No'
      : String(value);
}
