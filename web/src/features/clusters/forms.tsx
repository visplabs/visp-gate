import type { Cluster, Engine, Health, Project } from '../../api/types';
import { useEffect, useRef, useState } from 'react';
import { useAction, useResource } from '../../lib/query';
import {
  Button,
  EnvBadge,
  Field,
  HealthBadge,
  Modal,
  Picker,
  ErrorPanel,
  Confirm,
  FormError,
} from '../../components/ui';
import { defaultPolicy } from '../../api/fixtures';
import { localTlsSuggestion, tlsFailureHint } from '../../lib/tls';
import { counted, message } from '../../lib/utils';
export type ClusterDraft = Omit<
  Cluster,
  'id' | 'health' | 'my_access' | 'created_at' | 'updated_at' | 'provider'
> & {
  password: string;
  /** Empty until someone chooses: a new cluster has no provider assumed. */
  provider: Cluster['provider'] | '';
};
/** What the connection test said last, for the endpoint as it is now. */
export type TestOutcome =
  { state: 'none' } | { state: 'passed' } | { state: 'failed'; reason: string };
/** Copies only the connection fields allowed by the HTTP contract. */
export function connectionDraft(cluster: Cluster): ClusterDraft {
  const {
    project_id,
    name,
    engine,
    provider,
    region,
    environment,
    host,
    port,
    database,
    username,
    tls_mode,
    replica_host,
    replica_port,
    tags,
  } = cluster;
  return {
    project_id,
    name,
    engine,
    provider,
    region,
    environment,
    host,
    port,
    database,
    username,
    tls_mode,
    replica_host,
    replica_port,
    tags,
    password: '',
  };
}
const initialDraft: ClusterDraft = {
  project_id: '',
  name: '',
  engine: 'postgres',
  provider: '',
  region: 'us-east-1',
  environment: 'production',
  host: '',
  port: 5432,
  database: '',
  username: '',
  password: '',
  tls_mode: 'verify_full',
  replica_host: null,
  replica_port: null,
  tags: {},
};
/** Parses `key=value, key2=value2`; values may themselves contain `=`. */
function parseTags(text: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const part of text.split(',')) {
    const tag = part.trim();
    const at = tag.indexOf('=');
    if (at > 0) tags[tag.slice(0, at).trim()] = tag.slice(at + 1).trim();
  }
  return tags;
}
/** The provider picker's button, focused when it must be chosen. */
const PROVIDER_ID = 'add-cluster-provider';
const options = (values: string[]) =>
  values.map((value) => ({ value, label: value.replaceAll('_', ' ') }));
export function ConnectionFields({
  draft,
  update,
  requirePassword = false,
  adding = false,
}: {
  draft: ClusterDraft;
  update: (values: Partial<ClusterDraft>) => void;
  requirePassword?: boolean;
  /** A new cluster: its password is simply required, not re-entered. */
  adding?: boolean;
}) {
  const suggestion = localTlsSuggestion(draft.host, draft.tls_mode);
  return (
    <>
      <div className="form-grid">
        <Field label="Database engine">
          <Picker
            value={draft.engine}
            label="Database engine"
            options={[
              { value: 'postgres', label: 'PostgreSQL' },
              { value: 'mysql', label: 'MySQL' },
            ]}
            onChange={(engine) =>
              update({
                engine: engine as Engine,
                port: engine === 'postgres' ? 5432 : 3306,
              })
            }
          />
        </Field>
        <Field
          label="TLS mode"
          hint={
            adding
              ? 'Verify full encrypts the connection and checks the server’s certificate and name; change it only for a database without a certificate the gateway trusts (require) or without TLS at all (disable).'
              : undefined
          }
        >
          <Picker
            value={draft.tls_mode}
            label="TLS mode"
            options={options(['disable', 'prefer', 'require', 'verify_full'])}
            onChange={(value) =>
              update({ tls_mode: value as ClusterDraft['tls_mode'] })
            }
          />
        </Field>
        <Field label="Host">
          <input
            required
            value={draft.host}
            onChange={(e) => update({ host: e.target.value })}
            placeholder="database.internal.example.com"
          />
        </Field>
        <Field label="Port">
          <input
            type="number"
            required
            min={1}
            max={65535}
            value={draft.port}
            onChange={(e) => update({ port: Number(e.target.value) })}
          />
        </Field>
        <Field label="Database">
          <input
            required
            value={draft.database}
            onChange={(e) => update({ database: e.target.value })}
          />
        </Field>
        <Field label="Username">
          <input
            required
            value={draft.username}
            onChange={(e) => update({ username: e.target.value })}
            autoComplete="off"
          />
        </Field>
        <Field
          label={requirePassword ? 'Password' : 'Rotate password (optional)'}
          hint={
            requirePassword && !adding
              ? 'Changing the connection endpoint requires re-entering the password.'
              : 'Write-only. Stored encrypted by the gateway.'
          }
        >
          <input
            type="password"
            required={requirePassword}
            value={draft.password}
            onChange={(e) => update({ password: e.target.value })}
            autoComplete="new-password"
            placeholder={
              requirePassword ? '' : 'Leave blank to keep current password'
            }
          />
        </Field>
        <Field label="Read replica host (optional)">
          <input
            value={draft.replica_host ?? ''}
            onChange={(e) => update({ replica_host: e.target.value || null })}
          />
        </Field>
        {draft.replica_host && (
          <Field label="Read replica port">
            <input
              type="number"
              min={1}
              max={65535}
              value={draft.replica_port ?? draft.port}
              onChange={(e) => update({ replica_port: Number(e.target.value) })}
            />
          </Field>
        )}
      </div>
      {suggestion && (
        <div className="callout" role="note">
          {suggestion}
        </div>
      )}
    </>
  );
}
export function ConnectionTest({
  draft,
  clusterId,
  requirePassword = !clusterId,
  onOutcome,
  hidden = false,
}: {
  draft: ClusterDraft;
  clusterId?: string;
  requirePassword?: boolean;
  /** Kept, out of sight: its result stays while another step shows. */
  hidden?: boolean;
  /** Told what the test says now: nothing yet, passed, or why it failed. */
  onOutcome?: (outcome: TestOutcome) => void;
}) {
  const test = useAction<Health>('');
  const { reset } = test;
  const failure = test.error
    ? message(test.error)
    : test.data?.status === 'down'
      ? (test.data.error ?? 'The gateway could not connect.')
      : null;
  const passed = !!test.data && test.data.status !== 'down';
  useEffect(() => {
    onOutcome?.(
      failure !== null
        ? { state: 'failed', reason: failure }
        : passed
          ? { state: 'passed' }
          : { state: 'none' },
    );
  }, [onOutcome, failure, passed]);
  // A result only describes the endpoint that was tested; drop it on edits.
  useEffect(() => {
    reset();
  }, [
    reset,
    draft.engine,
    draft.host,
    draft.port,
    draft.database,
    draft.username,
    draft.tls_mode,
    draft.password,
  ]);
  return (
    <div className="connection-test" hidden={hidden}>
      <Button
        disabled={
          test.isPending ||
          !draft.host ||
          !draft.database ||
          !draft.username ||
          (requirePassword && !draft.password)
        }
        onClick={() =>
          test.mutate({
            path: '/clusters/test-connection',
            body: {
              engine: draft.engine,
              host: draft.host,
              port: draft.port,
              database: draft.database,
              username: draft.username,
              tls_mode: draft.tls_mode,
              ...(draft.password
                ? { password: draft.password }
                : { cluster_id: clusterId }),
            },
          })
        }
      >
        {test.isPending ? 'Testing…' : 'Test connection'}
      </Button>
      {test.error && <ErrorPanel error={test.error} />}
      {test.data?.status === 'down' && (
        <div className="callout danger" role="alert">
          <HealthBadge status="down" latency={null} />
          <div>
            <strong>
              {test.data.error ?? 'The gateway could not connect.'}
            </strong>
            <p>
              {tlsFailureHint('down', draft.tls_mode) ??
                'Check the host, port, database, username and password.'}
            </p>
          </div>
        </div>
      )}
      {test.data && test.data.status !== 'down' && (
        <div className="callout success">
          <HealthBadge
            status={test.data.status}
            latency={test.data.latency_ms}
          />
          <span>
            {test.data.server_version} ·{' '}
            {test.data.is_replica ? 'read replica' : 'primary'}
          </span>
        </div>
      )}
    </div>
  );
}
export function AddCluster({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [draft, setDraft] = useState<ClusterDraft>(initialDraft),
    [step, setStep] = useState(0),
    [createProject, setCreateProject] = useState(false),
    [tagsText, setTagsText] = useState(''),
    [newProject, setNewProject] = useState(''),
    [providerMissing, setProviderMissing] = useState(false),
    [outcome, setOutcome] = useState<TestOutcome>({ state: 'none' }),
    [unverified, setUnverified] = useState(false);
  // One cluster per Create: a double click submits before `isPending`.
  const saving = useRef(false);
  // A reopened wizard does not keep the last attempt's complaint, however
  // it was closed (Cancel, Escape or the browser's Back).
  if (!open && providerMissing) setProviderMissing(false);
  const openChange = (next: boolean) => onOpenChange(next);
  const projects = useResource<{ items: Project[] }>('/projects'),
    addProject = useAction<Project>('Project created'),
    create = useAction<Cluster>('Cluster created');
  const update = (values: Partial<ClusterDraft>) =>
    setDraft((draft) => ({ ...draft, ...values }));
  const save = () => {
    if (saving.current) return;
    saving.current = true;
    create.mutate(
      {
        path: '/clusters',
        body: {
          ...draft,
          replica_port: draft.replica_host
            ? (draft.replica_port ?? draft.port)
            : null,
        },
      },
      {
        onSuccess: () => {
          setUnverified(false);
          openChange(false);
          setDraft(initialDraft);
          setTagsText('');
          setStep(0);
        },
        onSettled: () => {
          saving.current = false;
        },
      },
    );
  };
  const policy = defaultPolicy(draft.environment);
  const submitProject = () => {
    const name = newProject.trim();
    if (!name || addProject.isPending) return;
    addProject.mutate(
      { path: '/projects', body: { name, description: '' } },
      {
        onSuccess: (project) => {
          update({ project_id: project.id });
          setCreateProject(false);
          setNewProject('');
        },
      },
    );
  };
  return (
    <Modal
      open={open}
      onOpenChange={openChange}
      title="Add a cluster"
      description="Credentials are encrypted and never returned to your browser."
      wide
    >
      <ol className="wizard-steps">
        {['Basics', 'Connection', 'Review'].map((name, i) => (
          <li
            className={step === i ? 'active' : step > i ? 'complete' : ''}
            key={name}
          >
            <span>{i + 1}</span>
            {name}
          </li>
        ))}
      </ol>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (create.isPending) return;
          if (step < 2) {
            if (step === 0 && !draft.project_id) return;
            // Where the database runs is never assumed: ask for it.
            if (step === 0 && !draft.provider) {
              setProviderMissing(true);
              document.getElementById(PROVIDER_ID)?.focus();
              return;
            }
            setStep(step + 1);
          } else if (outcome.state !== 'passed') setUnverified(true);
          else save();
        }}
      >
        {step === 0 && (
          <>
            <div className="form-grid">
              <Field label="Project">
                <Picker
                  value={draft.project_id}
                  label="Project"
                  onChange={(value) => update({ project_id: value })}
                  emptyText={
                    projects.isPending
                      ? 'Loading projects…'
                      : 'No projects yet. Create one in Settings first.'
                  }
                  options={
                    projects.data?.items.map((p) => ({
                      value: p.id,
                      label: p.name,
                    })) ?? []
                  }
                />
              </Field>
              <Button
                aria-expanded={createProject}
                onClick={() => setCreateProject((value) => !value)}
              >
                + Create project
              </Button>
              <Field label="Cluster name">
                <input
                  value={draft.name}
                  onChange={(e) => update({ name: e.target.value })}
                  required
                  placeholder="commerce-primary"
                />
              </Field>
              <Field label="Environment">
                <Picker
                  value={draft.environment}
                  label="Environment"
                  options={options(['production', 'staging', 'development'])}
                  onChange={(value) =>
                    update({
                      environment: value as ClusterDraft['environment'],
                    })
                  }
                />
              </Field>
              <div>
                <Field label="Provider">
                  <Picker
                    id={PROVIDER_ID}
                    value={draft.provider}
                    label="Provider"
                    placeholder="Choose where it runs…"
                    aria-invalid={providerMissing}
                    aria-describedby={
                      providerMissing ? `${PROVIDER_ID}-error` : undefined
                    }
                    options={options([
                      'aws',
                      'gcp',
                      'azure',
                      'onprem',
                      'other',
                    ])}
                    onChange={(value) => {
                      setProviderMissing(false);
                      update({ provider: value as ClusterDraft['provider'] });
                    }}
                  />
                </Field>
                {providerMissing && (
                  <FormError id={`${PROVIDER_ID}-error`}>
                    Choose where the database runs.
                  </FormError>
                )}
              </div>
              <Field label="Region">
                <input
                  required
                  value={draft.region}
                  onChange={(e) => update({ region: e.target.value })}
                />
              </Field>
              <Field
                label="Tags"
                hint="Comma-separated key=value pairs, e.g. team=commerce, owner=platform"
              >
                <input
                  value={tagsText}
                  onChange={(e) => {
                    setTagsText(e.target.value);
                    update({ tags: parseTags(e.target.value) });
                  }}
                />
              </Field>
            </div>
            {createProject && (
              <div className="inline-project">
                <Field label="New project name">
                  <input
                    value={newProject}
                    onChange={(e) => setNewProject(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      submitProject();
                    }}
                  />
                </Field>
                <Button
                  disabled={addProject.isPending || !newProject.trim()}
                  onClick={submitProject}
                >
                  Create project
                </Button>
              </div>
            )}
          </>
        )}
        {step === 1 && (
          <>
            <ConnectionFields
              draft={draft}
              update={update}
              requirePassword
              adding
            />
          </>
        )}
        {/* The test and its result belong to the wizard, not to the step:
            they stay through Back and Continue, and the test drops its
            result when a tested field changes. */}
        <ConnectionTest
          draft={draft}
          onOutcome={setOutcome}
          hidden={step !== 1}
        />
        {step === 2 && (
          <>
            <div className="cluster-review">
              <h3>
                {draft.name} <EnvBadge environment={draft.environment} />
              </h3>
              <p className="mono">
                {draft.host}:{draft.port} / {draft.database}
              </p>
              <p>
                {draft.engine} · {draft.provider} · {draft.region}
              </p>
            </div>
            <h3>Default safety policy</h3>
            <dl className="review-policy">
              <dt>Maximum rows</dt>
              <dd>{counted(policy.max_rows, 'row')}</dd>
              <dt>Statement timeout</dt>
              <dd>{counted(policy.statement_timeout_ms / 1000, 'second')}</dd>
              <dt>Writes</dt>
              <dd>
                {policy.allow_writes ? 'Allowed with approval' : 'Disabled'}
              </dd>
              <dt>DDL</dt>
              <dd>Disabled</dd>
              <dt>Read routing</dt>
              <dd>Healthy replica preferred</dd>
            </dl>
            <div className="callout warning">
              Review the connection and environment carefully before saving. You
              can adjust the policy after creation.
            </div>
          </>
        )}
        <div className="dialog-actions">
          {step > 0 && <Button onClick={() => setStep(step - 1)}>Back</Button>}
          <Button onClick={() => openChange(false)}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={create.isPending || (step === 0 && !draft.project_id)}
          >
            {create.isPending
              ? 'Creating…'
              : step === 2
                ? 'Create cluster'
                : 'Continue'}
          </Button>
        </div>
      </form>
      <Confirm
        open={unverified}
        onOpenChange={setUnverified}
        title="Save without a passed connection test?"
        description={`${
          outcome.state === 'failed'
            ? `The connection test failed: ${outcome.reason.replace(/\.$/, '')}.`
            : 'The connection was not tested.'
        } The cluster is saved as it is, and its queries fail until the gateway can connect.`}
        confirmLabel="Save anyway"
        busy={create.isPending}
        busyLabel="Creating…"
        onConfirm={save}
      />
    </Modal>
  );
}
