import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { UnsavedChangesGuard } from '../../components/unsaved-guard';
import { useUser } from '../auth/session';
import { usePageTitle } from '../../lib/page-title';
import { AboutConsole } from './about';
import { PersonalSettings } from './preferences';
import { NoticeSettingsPanel } from './notices';
import { DiscoverySources } from '../discovery/sources';
import { useAction, useResource } from '../../lib/query';
import {
  Button,
  ChipInput,
  Confirm,
  ErrorPanel,
  Skeleton,
  TabBar,
  SwitchRow,
  FormError,
} from '../../components/ui';
import { isCidr } from '../../lib/utils';
type Network = { allowed_cidrs: string[]; trust_proxy_headers: boolean };
export function SettingsPage() {
  const [params, setParams] = useSearchParams();
  const user = useUser(),
    admin = user?.org_role === 'admin';
  const asked = params.get('tab');
  const tab =
    admin && asked !== 'preferences'
      ? asked === 'discovery' || asked === 'notices'
        ? asked
        : 'general'
      : 'preferences';
  const tabs = [
    ...(admin
      ? [
          { value: 'general', label: 'General' },
          { value: 'notices', label: 'Notices' },
          { value: 'discovery', label: 'Cloud discovery' },
        ]
      : []),
    { value: 'preferences', label: 'Profile' },
  ];
  // The browser tab names the settings tab: "Notices · Settings".
  const label = tabs.find((item) => item.value === tab)?.label;
  usePageTitle(tab === 'general' || !label ? null : `${label} · Settings`);
  // One h1 for the page; each tab's content starts at h2 (I4 E23).
  return (
    <div className="settings-root">
      <div className="page-heading">
        <h1>Settings</h1>
      </div>
      <TabBar
        value={tab}
        onChange={(value) => setParams({ tab: value })}
        items={tabs}
      >
        {tab === 'preferences' ? (
          <PersonalSettings />
        ) : tab === 'discovery' ? (
          <DiscoverySources />
        ) : tab === 'notices' ? (
          <NoticeSettingsPanel />
        ) : (
          <GeneralSettings />
        )}
      </TabBar>
    </div>
  );
}
function GeneralSettings() {
  const query = useResource<Network>('/settings/network');
  return (
    <>
      <div className="page-heading">
        <div>
          <h2>Workspace settings</h2>
          <p>
            Organization-wide network protection and application information.
          </p>
        </div>
      </div>
      {query.isPending ? (
        <Skeleton />
      ) : query.error ? (
        <ErrorPanel error={query.error} />
      ) : (
        <NetworkForm key={JSON.stringify(query.data)} original={query.data} />
      )}
      <AboutConsole />
    </>
  );
}
function NetworkForm({ original }: { original: Network }) {
  const [draft, setDraft] = useState(original),
    [confirm, setConfirm] = useState(false);
  const save = useAction('Network policy saved');
  const invalid = draft.allowed_cidrs.some((cidr) => !isCidr(cidr)),
    changed = JSON.stringify(original) !== JSON.stringify(draft);
  return (
    <div className="settings-page">
      <section className="settings-section">
        <h3>Network allowlist</h3>
        <p className="muted">
          Restrict the client networks that can reach database queries.
        </p>
        <ChipInput
          label="Organization allowed CIDRs"
          value={draft.allowed_cidrs}
          onChange={(allowed_cidrs) =>
            setDraft((draft) => ({ ...draft, allowed_cidrs }))
          }
          validate={isCidr}
          help="Use CIDR notation, such as 10.0.0.0/8 or 2001:db8::/32."
        />
        <SwitchRow
          label="Trust proxy headers"
          description="Use forwarded client IPs only behind a trusted reverse proxy."
          checked={draft.trust_proxy_headers}
          onChange={(trust_proxy_headers) =>
            setDraft((draft) => ({ ...draft, trust_proxy_headers }))
          }
        />
        <div className="callout warning">
          Changing network rules can lock out colleagues. Only trust proxy
          headers behind a trusted reverse proxy. The server refuses rules that
          would lock out your current IP.
        </div>
        {invalid && (
          <FormError>
            Remove or correct the highlighted CIDRs before saving.
          </FormError>
        )}
        <Button
          variant="primary"
          disabled={!changed || invalid}
          onClick={() => setConfirm(true)}
        >
          Review network changes
        </Button>
      </section>
      <UnsavedChangesGuard when={changed} what="network changes" />
      <Confirm
        open={confirm}
        onOpenChange={setConfirm}
        title="Update organization network policy?"
        confirmLabel="Update network policy"
        busyLabel="Saving…"
        description="These rules affect everyone. Confirm that your trusted networks and reverse proxy settings are correct."
        busy={save.isPending}
        onConfirm={() =>
          save.mutate(
            { path: '/settings/network', method: 'PUT', body: draft },
            { onSuccess: () => setConfirm(false) },
          )
        }
      >
        <pre className="json-preview">{JSON.stringify(draft, null, 2)}</pre>
      </Confirm>
    </div>
  );
}
