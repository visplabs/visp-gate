import { describe, it, expect } from 'vitest';
import { createMockTransport } from '../src/api/mock';
import type {
  Analysis,
  HistoryEntry,
  Page,
  Approval,
  Cluster,
  QueryResult,
  User,
} from '../src/api/types';
const post = (body: unknown): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
});
async function setup() {
  const api = createMockTransport({ delay: 0 });
  const { user } = await api<{ user: User }>(
    '/auth/login',
    post({ email: 'admin@visp.dev', password: 'demo-password' }),
  );
  const { items } = await api<{ items: Cluster[] }>('/clusters');
  return { api, user, cluster: items[0]! };
}
describe('demo API safety and lifecycle', () => {
  it('requires a session and rejects invalid credentials', async () => {
    const api = createMockTransport({ delay: 0 });
    await expect(api('/clusters')).rejects.toMatchObject({ status: 401 });
    await expect(
      api('/auth/login', post({ email: 'admin@visp.dev', password: 'wrong' })),
    ).rejects.toMatchObject({ status: 401 });
  });
  it('enforces a read limit and rejects unsafe writes, sleep, CTE writes and multiple statements', async () => {
    const { api, cluster } = await setup();
    const analyze = (sql: string) =>
      api<Analysis>(`/clusters/${cluster.id}/analyze`, post({ sql }));
    expect(await analyze('SELECT * FROM users')).toMatchObject({
      verdict: 'allow',
      rewritten_sql: expect.stringContaining('LIMIT'),
    });
    for (const sql of [
      'DELETE FROM users',
      "UPDATE users SET name = 'x'",
      'SELECT pg_sleep(60)',
      'WITH removed AS (DELETE FROM users RETURNING *) SELECT * FROM removed',
      'SELECT 1; DELETE FROM users',
    ])
      expect(await analyze(sql)).toMatchObject({ verdict: 'deny' });
    expect(
      await analyze("UPDATE users SET name = 'x' WHERE id = 1"),
    ).toMatchObject({ verdict: 'requires_approval' });
  });
  it('cannot execute writes without approval and enforces four-eyes', async () => {
    const { api, cluster } = await setup();
    const sql = "UPDATE users SET name = 'x' WHERE id = 1";
    await expect(
      api(`/clusters/${cluster.id}/query`, post({ sql })),
    ).rejects.toMatchObject({ code: 'approval_required' });
    const approval = await api<Approval>(
      '/approvals',
      post({ cluster_id: cluster.id, sql, reason: 'Fix name' }),
    );
    await expect(
      api(`/approvals/${approval.id}/approve`, post({})),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('allows another admin to approve, executes once, and retains the result', async () => {
    const { api } = await setup();
    const clusters = await api<{ items: Cluster[] }>('/clusters');
    const cluster = clusters.items.find((c) => c.name === 'checkout-staging')!;
    const approval = await api<Approval>(
      '/approvals',
      post({
        cluster_id: cluster.id,
        sql: "UPDATE users SET name = 'x' WHERE id = 1",
        reason: 'Fix name',
      }),
    );
    await api(
      '/auth/login',
      post({ email: 'reviewer@visp.dev', password: 'demo-password' }),
    );
    await api(`/approvals/${approval.id}/approve`, post({ note: 'Reviewed' }));
    expect(
      await api<Approval>(`/approvals/${approval.id}/execute`, post({})),
    ).toMatchObject({ status: 'executed', result: { affected_rows: 1 } });
    const history = await api<Page<HistoryEntry>>('/history');
    expect(
      history.items
        .filter((row) => row.approval_id === approval.id)
        .map((row) => row.execution_kind)
        .sort(),
    ).toEqual(['execution', 'preview']);
    await expect(
      api(`/approvals/${approval.id}/execute`, post({})),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('cancels by client-generated query id and records blocked history', async () => {
    const { api, cluster } = await setup();
    const before = await api<{ ok_24h: number }>('/overview');
    const query_id = crypto.randomUUID();
    const pending = api<QueryResult>(
      `/clusters/${cluster.id}/query`,
      post({ sql: 'SELECT * FROM users', query_id }),
    );
    await api(`/queries/${query_id}/cancel`, post({}));
    // As the gateway answers a cancelled query.
    await expect(pending).rejects.toMatchObject({
      code: 'upstream',
      status: 502,
      message: 'Query cancelled',
    });
    expect(await api('/overview')).toMatchObject({
      ok_24h: before.ok_24h,
      cancelled_24h: 1,
    });
    await expect(
      api(`/clusters/${cluster.id}/query`, post({ sql: 'DELETE FROM users' })),
    ).rejects.toMatchObject({ code: 'query_denied' });
    const history = await api<{ items: { status: string }[] }>(
      '/history?status=blocked',
    );
    expect(history.items.some((row) => row.status === 'blocked')).toBe(true);
  });
  it('scopes member totals and review queues to the corresponding lists', async () => {
    const { api } = await setup();
    const { user } = await api<{ user: User }>(
      '/auth/login',
      post({ email: 'member@visp.dev', password: 'demo-password' }),
    );
    const rows = await api<Page<HistoryEntry>>('/history?window=24h&limit=200');
    expect(rows.items.every((row) => row.user_id === user.id)).toBe(true);
    const pending = await api<Page<Approval>>('/approvals?status=pending');
    expect(await api('/overview')).toMatchObject({
      queries_24h: rows.items.length,
      ok_24h: rows.items.filter((row) => row.status === 'ok').length,
      pending_approvals: pending.items.length,
    });
    expect(await api('/approvals?reviewable=true')).toMatchObject({
      items: [],
      counts: { reviewable: 0 },
    });
  });
  it('counts an approved write a member ran for someone else as History lists it', async () => {
    const { api } = await setup();
    const signIn = (email: string) =>
      api<{ user: User }>(
        '/auth/login',
        post({ email, password: 'demo-password' }),
      );
    const { user: member } = await signIn('member@visp.dev');
    await signIn('admin@visp.dev');
    const clusters = await api<Page<Cluster>>('/clusters');
    const cluster = clusters.items.find((c) => c.name === 'checkout-staging')!;
    const grant = await api<{ id: string }>(
      '/grants',
      post({
        user_id: member.id,
        scope: 'cluster',
        scope_id: cluster.id,
        level: 'admin',
      }),
    );
    const approval = await api<Approval>(
      '/approvals',
      post({
        cluster_id: cluster.id,
        sql: "UPDATE users SET name = 'x' WHERE id = 1",
        reason: 'Fix name',
      }),
    );
    // The member's last day: the Overview's numbers against History's rows.
    const lastDay = async () => {
      const { items } = await api<Page<HistoryEntry>>(
        '/history?window=24h&limit=200',
      );
      expect(await api('/overview')).toMatchObject({
        queries_24h: items.length,
        ok_24h: items.filter((row) => row.status === 'ok').length,
        recent_queries: items.slice(0, 10),
      });
      return {
        count: items.length,
        ran: items.filter((row) => row.approval_id === approval.id),
      };
    };
    await signIn('member@visp.dev');
    const before = await lastDay();
    expect(before.ran).toEqual([]);
    await api(`/approvals/${approval.id}/approve`, post({ note: 'Reviewed' }));
    await api(`/approvals/${approval.id}/execute`, post({}));
    const after = await lastDay();
    expect(after.count).toBe(before.count + 1);
    expect(after.ran).toMatchObject([
      { kind: 'approved_write', executed_by: member.id, status: 'ok' },
    ]);
    // Without the grant the write is someone else's again.
    await signIn('admin@visp.dev');
    await api(`/grants/${grant.id}`, { method: 'DELETE' });
    await signIn('member@visp.dev');
    expect(await lastDay()).toEqual(before);
  });
  it('does not expose connection passwords and prevents deleting a populated project', async () => {
    const { api, cluster } = await setup();
    expect(cluster).not.toHaveProperty('password');
    await expect(
      api(`/projects/${cluster.project_id}`, { method: 'DELETE' }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('restricts member administration and validates policy/network inputs', async () => {
    const { api, cluster } = await setup();
    await expect(
      api('/settings/network', {
        method: 'PUT',
        body: JSON.stringify({
          allowed_cidrs: ['bad'],
          trust_proxy_headers: false,
        }),
      }),
    ).rejects.toMatchObject({ status: 400 });
    await api(
      '/auth/login',
      post({ email: 'member@visp.dev', password: 'demo-password' }),
    );
    await expect(api('/users')).rejects.toMatchObject({ status: 403 });
    await expect(
      api(`/clusters/${cluster.id}/policy`, { method: 'PUT', body: '{}' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('hardened administration and approval contract', () => {
  it('lists grants including projects without clusters and supports cursors and filters', async () => {
    const { api, user } = await setup();
    const project = await api<{ id: string }>(
      '/projects',
      post({ name: 'Empty', description: '' }),
    );
    const grant = await api<{ id: string }>(
      '/grants',
      post({
        user_id: user.id,
        scope: 'project',
        scope_id: project.id,
        level: 'read',
      }),
    );
    const filtered = await api<{
      items: { id: string }[];
      next_cursor: string | null;
    }>(`/grants?scope=project&scope_id=${project.id}&user_id=${user.id}`);
    expect(filtered.items.map((g) => g.id)).toEqual([grant.id]);
    expect(filtered.next_cursor).toBeNull();
    const first = await api<{ items: { id: string }[]; next_cursor: string }>(
      '/grants?limit=1',
    );
    const second = await api<{ items: { id: string }[] }>(
      `/grants?limit=1&cursor=${first.next_cursor}`,
    );
    expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
    await expect(api('/grants?limit=0')).rejects.toMatchObject({
      code: 'validation',
      status: 400,
    });
  });
  it('supports scoped user lookup without granting full user administration', async () => {
    const { api, cluster } = await setup();
    const member = (await api<{ items: User[] }>('/users')).items.find(
      (u) => u.org_role === 'member',
    )!;
    await api(
      '/grants',
      post({
        user_id: member.id,
        scope: 'cluster',
        scope_id: cluster.id,
        level: 'admin',
      }),
    );
    await api(
      '/auth/login',
      post({ email: member.email, password: 'demo-password' }),
    );
    await expect(api('/users')).rejects.toMatchObject({ status: 403 });
    const found = await api<{
      items: { id: string; email: string; name: string }[];
    }>('/users/lookup?q=alex');
    expect(found.items).toHaveLength(1);
    expect(Object.keys(found.items[0]!)).toEqual(['id', 'email', 'name']);
    await expect(api('/users/lookup?q=a')).rejects.toMatchObject({
      status: 400,
    });
    const grants = await api<{ items: { scope_id: string }[] }>('/grants');
    expect(grants.items.every((g) => g.scope_id === cluster.id)).toBe(true);
  });
  it('paginates approval summaries, returns full details and does not leak result rows into lists', async () => {
    const { api, cluster } = await setup();
    const sql = `UPDATE users SET name = '${'x'.repeat(2100)}' WHERE id = 1`;
    const approval = await api<Approval>(
      '/approvals',
      post({ cluster_id: cluster.id, sql, reason: 'Long SQL' }),
    );
    const first = await api<{ items: Approval[]; next_cursor: string }>(
      '/approvals?limit=1',
    );
    expect(first.next_cursor).toBeTruthy();
    expect(first.items[0]).toMatchObject({
      id: approval.id,
      sql_truncated: true,
      result: null,
      error: null,
    });
    expect([...first.items[0]!.sql]).toHaveLength(2000);
    expect(await api<Approval>(`/approvals/${approval.id}`)).toMatchObject({
      sql,
      sql_truncated: false,
    });
    await expect(api('/approvals?limit=101')).rejects.toMatchObject({
      status: 400,
    });
  });
  it('requires a new password when changing any connection endpoint field and rejects control characters', async () => {
    const { api, cluster } = await setup();
    await expect(
      api(`/clusters/${cluster.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ host: 'changed.example' }),
      }),
    ).rejects.toMatchObject({
      code: 'validation',
      message:
        'Changing the connection endpoint requires re-entering the password',
    });
    await expect(
      api(
        '/clusters/test-connection',
        post({
          engine: cluster.engine,
          host: 'changed.example',
          port: cluster.port,
          database: cluster.database,
          username: cluster.username,
          tls_mode: cluster.tls_mode,
          cluster_id: cluster.id,
        }),
      ),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      api('/projects', post({ name: 'bad\u0000', description: '' })),
    ).rejects.toMatchObject({ code: 'validation' });
  });
});
describe('deleting a user who never signed in (E24)', () => {
  const remove = (api: ReturnType<typeof createMockTransport>, id: string) =>
    api(`/users/${id}?permanent=true`, { method: 'DELETE' });
  it('removes an invited account and its grants, and records who it was', async () => {
    const { api } = await setup();
    const invited = await api<User>(
      '/users',
      post({
        email: 'riley@visp.dev',
        name: 'Riley Park',
        password: 'strong-demo-password',
        org_role: 'member',
      }),
    );
    expect(invited.last_login_at).toBeNull();
    const project = await api<{ id: string }>(
      '/projects',
      post({ name: 'Riley project', description: '' }),
    );
    await api(
      '/grants',
      post({
        user_id: invited.id,
        scope: 'project',
        scope_id: project.id,
        level: 'read',
      }),
    );
    const grantsOf = async () =>
      (await api<{ items: unknown[] }>(`/grants?user_id=${invited.id}`)).items;
    expect(await grantsOf()).toHaveLength(1);
    await remove(api, invited.id);
    const { items } = await api<{ items: User[] }>('/users');
    expect(items.some((user) => user.id === invited.id)).toBe(false);
    expect(await grantsOf()).toEqual([]);
    const audit = await api<{
      items: { action: string; target_id: string; details: unknown }[];
    }>('/audit?action=user.delete');
    expect(audit.items).toEqual([
      expect.objectContaining({
        target_id: invited.id,
        details: expect.objectContaining({
          email: 'riley@visp.dev',
          grants_removed: 1,
        }),
      }),
    ]);
    await expect(remove(api, invited.id)).rejects.toMatchObject({
      status: 404,
    });
  });
  it('refuses a signed-in account and your own, and keeps DELETE without the flag a disable', async () => {
    const { api, user } = await setup();
    const { items } = await api<{ items: User[] }>('/users');
    const member = items.find((u) => u.email === 'member@visp.dev')!;
    await expect(remove(api, member.id)).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    await expect(remove(api, user.id)).rejects.toMatchObject({
      status: 400,
    });
    await api(`/users/${member.id}`, { method: 'DELETE' });
    const after = await api<{ items: User[] }>('/users');
    expect(after.items.find((u) => u.id === member.id)?.disabled).toBe(true);
    // As the server, the event records the email.
    const disabled = await api<{
      items: { target_id: string; details: unknown }[];
    }>('/audit?action=user.disable');
    expect(disabled.items).toEqual([
      expect.objectContaining({
        target_id: member.id,
        details: { email: 'member@visp.dev' },
      }),
    ]);
  });
  it('reads the flag as the server does: true or false, once, and nothing else', async () => {
    const { api } = await setup();
    let n = 0;
    const invite = () =>
      api<User>(
        '/users',
        post({
          email: `flag${++n}@visp.dev`,
          name: `Flag ${n}`,
          password: 'strong-demo-password',
          org_role: 'member',
        }),
      );
    const stateOf = async (id: string) => {
      const { items } = await api<{ items: User[] }>('/users');
      const user = items.find((user) => user.id === id);
      return !user ? 'gone' : user.disabled ? 'disabled' : 'active';
    };
    // The table from the server (crates/vda-server/src/admin.rs DeleteUser).
    const table: [string, 'gone' | 'disabled' | 400][] = [
      ['', 'disabled'],
      ['?permanent=true', 'gone'],
      ['?permanent=%74rue', 'gone'],
      ['?permanent=false', 'disabled'],
      ['?permanent=1', 400],
      ['?permanent=TRUE', 400],
      ['?permanent=True', 400],
      ['?permanent=yes', 400],
      ['?permanent=maybe', 400],
      ['?permanent=', 400],
      ['?permanent', 400],
      ['?permanent=true%20', 400],
      ['?permanent=true&permanent=false', 400],
      ['?permanent=false&permanent=true', 400],
      ['?permanent=true&permanent=true', 400],
      ['?Permanent=true', 400],
      ['?permanent[]=true', 400],
      ['?permanent=true&x=1', 400],
      ['?x=1', 400],
    ];
    for (const [query, expected] of table) {
      const user = await invite();
      const answer = api(`/users/${user.id}${query}`, { method: 'DELETE' });
      if (expected === 400) {
        await expect(answer, query).rejects.toMatchObject({
          status: 400,
          code: 'validation',
          message: 'Invalid query parameters',
        });
        expect(await stateOf(user.id), query).toBe('active');
      } else {
        await answer;
        expect(await stateOf(user.id), query).toBe(expected);
      }
    }
  });
  it('as the server, nobody disables or demotes their own account', async () => {
    const { api, user } = await setup();
    const patch = (body: unknown) =>
      api(`/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(body) });
    for (const answer of [
      api(`/users/${user.id}`, { method: 'DELETE' }),
      patch({ disabled: true }),
      patch({ org_role: 'member' }),
    ])
      await expect(answer).rejects.toMatchObject({
        status: 400,
        code: 'validation',
      });
    const { items } = await api<{ items: User[] }>('/users');
    expect(items.find((u) => u.id === user.id)).toMatchObject({
      org_role: 'admin',
      disabled: false,
    });
    // Saving your own account unchanged still works.
    await expect(
      patch({ name: 'Alex Morgan', org_role: 'admin', disabled: false }),
    ).resolves.toMatchObject({ name: 'Alex Morgan' });
  });
  it('as the server, one signed-in administrator can take back an invitation, and an invited one counts once they sign in', async () => {
    const { api, user } = await setup();
    const { items } = await api<{ items: User[] }>('/users');
    // The seeded administrators have signed in. One of them is left.
    const admins = items.filter((u) => u.org_role === 'admin');
    expect(admins.map((u) => u.last_login_at)).not.toContain(null);
    for (const other of admins.filter((u) => u.id !== user.id))
      await api(`/users/${other.id}`, { method: 'DELETE' });
    const invite = (email: string) =>
      api<User>(
        '/users',
        post({
          email,
          name: 'Riley Park',
          password: 'strong-demo-password',
          org_role: 'admin',
        }),
      );
    const patch = (id: string, body: unknown) =>
      api(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    const disabled = await invite('disabled@visp.dev');
    await api(`/users/${disabled.id}`, { method: 'DELETE' });
    const demoted = await invite('demoted@visp.dev');
    await patch(demoted.id, { org_role: 'member' });
    const deleted = await invite('deleted@visp.dev');
    await remove(api, deleted.id);
    // Signed in, the invited administrator can be the only one.
    const invited = await invite('riley@visp.dev');
    await api(
      '/auth/login',
      post({ email: 'riley@visp.dev', password: 'strong-demo-password' }),
    );
    await patch(user.id, { disabled: true });
    const after = await api<{ items: User[] }>('/users');
    expect(
      after.items
        .filter((u) => u.org_role === 'admin' && !u.disabled)
        .map((u) => u.id),
    ).toEqual([invited.id]);
  });
  it('as the server, a refused change to a person changes nothing', async () => {
    const { api, user } = await setup();
    const login = (password: string) =>
      api('/auth/login', post({ email: user.email, password }));
    for (const body of [
      { disabled: true, password: 'brand-new-password-1', name: 'Changed' },
      { org_role: 'member', password: 'brand-new-password-2', name: 'Changed' },
    ])
      await expect(
        api(`/users/${user.id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      ).rejects.toMatchObject({ status: 400, code: 'validation' });
    for (const password of ['brand-new-password-1', 'brand-new-password-2'])
      await expect(login(password)).rejects.toMatchObject({ status: 401 });
    await expect(login('demo-password')).resolves.toMatchObject({
      user: { id: user.id, name: user.name },
    });
  });
  it('an account that signs in is no longer one that never did', async () => {
    const { api } = await setup();
    const invited = await api<User>(
      '/users',
      post({
        email: 'riley@visp.dev',
        name: 'Riley Park',
        password: 'strong-demo-password',
        org_role: 'member',
      }),
    );
    const { user } = await api<{ user: User }>(
      '/auth/login',
      post({ email: 'riley@visp.dev', password: 'strong-demo-password' }),
    );
    expect(user.last_login_at).not.toBeNull();
    await api(
      '/auth/login',
      post({ email: 'admin@visp.dev', password: 'demo-password' }),
    );
    await expect(remove(api, invited.id)).rejects.toMatchObject({
      status: 409,
    });
  });
});
