import { useSearchParams } from 'react-router-dom';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from '../../api/types';
import { useAction, useResource } from '../../lib/query';
import {
  AccountName,
  Badge,
  Button,
  Confirm,
  Empty,
  ErrorPanel,
  Field,
  FormError,
  Modal,
  Picker,
  Skeleton,
  RowMenu,
  SwitchRow,
} from '../../components/ui';
import { ApiError } from '../../api/errors';
import { message } from '../../lib/utils';
import { DateTime } from '../../components/ui/time';
import { useUser } from '../auth/session';
import { focusSoon } from '../../lib/filters';
export function UsersPage() {
  const query = useResource<{ items: User[] }>('/users'),
    current = useUser();
  const [params] = useSearchParams();
  const [editing, setEditing] = useState<User | 'new' | null>(
      params.get('add') === 'true' ? 'new' : null,
    ),
    [disable, setDisable] = useState<User | null>(null),
    [doomed, setDoomed] = useState<User | null>(null),
    [search, setSearch] = useState('');
  const searchField = useRef<HTMLInputElement>(null);
  const filtered = useMemo(() => {
    const needle = search.toLowerCase();
    return (
      query.data?.items.filter((user) =>
        `${user.name} ${user.email}`.toLowerCase().includes(needle),
      ) ?? []
    );
  }, [query.data, search]);
  const remove = useAction('User disabled and sessions revoked');
  const erase = useAction('User deleted');
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Users</h1>
          <p>Manage workspace identities and organization roles.</p>
        </div>
        <Button variant="primary" onClick={() => setEditing('new')}>
          Create user
        </Button>
      </div>
      <div className="filterbar">
        <input
          ref={searchField}
          aria-label="Search users"
          placeholder="Search by name or email…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {query.isPending ? (
        <Skeleton />
      ) : query.error ? (
        <ErrorPanel error={query.error} />
      ) : filtered.length === 0 && search ? (
        <Empty
          title="No users match this search"
          description="Clear the search to see every user."
          action={
            <Button
              onClick={() => {
                setSearch('');
                focusSoon(() => searchField.current);
              }}
            >
              Clear search
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <Empty
          title="No users yet"
          description="Create an identity to grant database access."
          action={
            <Button onClick={() => setEditing('new')}>Create user</Button>
          }
        />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Status</th>
                <th>Last login</th>
                <th>Created</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((user) => (
                <tr key={user.id}>
                  <td>
                    <strong>{user.name}</strong>
                    <small>{user.email}</small>
                  </td>
                  <td>
                    <Badge>{user.org_role}</Badge>
                  </td>
                  <td>
                    <Badge tone={user.disabled ? 'neutral' : 'success'}>
                      {user.disabled ? 'Disabled' : 'Active'}
                    </Badge>
                  </td>
                  <td>
                    <DateTime
                      value={user.last_login_at}
                      year="always"
                      missing="Never"
                    />
                  </td>
                  <td>
                    <DateTime value={user.created_at} year="always" />
                  </td>
                  <td>
                    <RowMenu
                      label={`Actions for ${user.name}`}
                      items={[
                        { label: 'Edit', onSelect: () => setEditing(user) },
                        ...(!user.disabled && user.id !== current?.id
                          ? [
                              {
                                label: 'Disable',
                                danger: true,
                                onSelect: () => setDisable(user),
                              },
                            ]
                          : []),
                        // Only an account that never signed in can go for
                        // good (the server also checks it left no trace).
                        ...(user.last_login_at === null &&
                        user.id !== current?.id
                          ? [
                              {
                                label: 'Delete user',
                                danger: true,
                                onSelect: () => {
                                  erase.reset();
                                  setDoomed(user);
                                },
                              },
                            ]
                          : []),
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title={editing === 'new' ? 'Create user' : 'Edit user'}
        description={
          editing === 'new'
            ? 'Add a person to this workspace and choose their role. They sign in with the email and password you set here.'
            : undefined
        }
      >
        {editing && (
          <UserForm
            key={editing === 'new' ? 'new' : editing.id}
            user={editing === 'new' ? undefined : editing}
            close={() => setEditing(null)}
          />
        )}
      </Modal>
      <Confirm
        open={!!disable}
        onOpenChange={(open) => {
          if (!open) setDisable(null);
        }}
        title="Disable this user?"
        confirmLabel="Disable user"
        busyLabel="Disabling…"
        description={`${disable?.name} will lose access and all active sessions will be revoked.`}
        busy={remove.isPending}
        danger
        onConfirm={() =>
          remove.mutate(
            { path: `/users/${disable?.id}`, method: 'DELETE' },
            { onSuccess: () => setDisable(null) },
          )
        }
      />
      <Confirm
        open={!!doomed}
        onOpenChange={(open) => {
          if (!open) setDoomed(null);
        }}
        title={`Delete ${doomed?.name ?? 'this user'}?`}
        confirmLabel="Delete user"
        busyLabel="Deleting…"
        description={`${doomed?.name} (${doomed?.email}) has never signed in. The account and its access are removed for good; this cannot be undone.`}
        // Busy until it closes: deleted, it waits for the list to be read
        // again, and the account is already gone.
        busy={erase.isPending || erase.isSuccess}
        danger
        returnFocusTo={() => searchField.current}
        onConfirm={() =>
          erase.mutate(
            {
              path: `/users/${doomed?.id}?permanent=true`,
              method: 'DELETE',
            },
            {
              // Closed once the list no longer has the row, so the focus
              // goes to the search field, not to a menu that is gone.
              onSuccess: () => void query.refetch().then(() => setDoomed(null)),
            },
          )
        }
      />
    </>
  );
}
function UserForm({ user, close }: { user?: User; close: () => void }) {
  const [role, setRole] = useState(user?.org_role ?? 'member'),
    [disabled, setDisabled] = useState(user?.disabled ?? false);
  // Errors are said in the form, at the field they are about.
  const save = useAction(user ? 'User updated' : 'User created', {
    quietErrors: true,
  });
  const emailTaken =
    !user && save.error instanceof ApiError && save.error.status === 409;
  // The field the error is about takes the focus, so it is read and fixed.
  const email = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (emailTaken) email.current?.focus();
  }, [emailTaken]);
  // An error is about what was sent: any edit clears it, also of the role
  // and of the switch, which are not fields of the form.
  const edited = () => {
    if (save.error) save.reset();
  };
  return (
    <form
      onChange={edited}
      onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending) return;
        const values = Object.fromEntries(new FormData(event.currentTarget));
        const { password, ...fields } = values;
        save.mutate(
          {
            path: user ? `/users/${user.id}` : '/users',
            method: user ? 'PATCH' : 'POST',
            body: {
              ...fields,
              org_role: role,
              ...(user ? { disabled } : {}),
              ...(password ? { password } : {}),
            },
          },
          { onSuccess: close },
        );
      }}
    >
      <Field label="Name">
        <input name="name" required defaultValue={user?.name} />
      </Field>
      {!user && (
        <>
          <Field label="Email">
            <input
              ref={email}
              name="email"
              type="email"
              required
              autoComplete="username"
              aria-invalid={emailTaken || undefined}
              aria-describedby={emailTaken ? 'user-email-taken' : undefined}
            />
          </Field>
          {emailTaken && (
            <FormError id="user-email-taken">
              A user with this email already exists. Use another email, or find
              that user in the list.
            </FormError>
          )}
        </>
      )}
      {user && <AccountName email={user.email} />}
      <Field label="Organization role">
        <Picker
          value={role}
          onChange={(value) => {
            setRole(value as User['org_role']);
            edited();
          }}
          label="Organization role"
          options={[
            { value: 'member', label: 'Member' },
            { value: 'admin', label: 'Administrator' },
          ]}
        />
      </Field>
      {role === 'admin' && (
        <div className="callout warning">
          Organization administrators have full access to every cluster.
        </div>
      )}
      <Field
        label={user ? 'Reset password (optional)' : 'Initial password'}
        hint="At least 12 characters."
      >
        <input
          name="password"
          type="password"
          minLength={12}
          required={!user}
          autoComplete="new-password"
        />
      </Field>
      {user && (
        <SwitchRow
          label="Disabled"
          checked={disabled}
          onChange={(value) => {
            setDisabled(value);
            edited();
          }}
        />
      )}
      {save.error && !emailTaken && (
        <FormError>{message(save.error)}</FormError>
      )}
      <div className="dialog-actions">
        <Button onClick={close}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {user ? 'Save user' : 'Create user'}
        </Button>
      </div>
    </form>
  );
}
