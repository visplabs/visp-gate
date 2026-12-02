import { useCallback, useSyncExternalStore } from 'react';
import type { Project } from '../api/types';
import { useUser } from '../features/auth/session';
import { useResource } from './query';
import { clusterListPath } from './workspace';

/**
 * The project a person last chose for the cluster list, kept in this
 * browser for that person only, so every way back to the list (the
 * sidebar, a cluster's back arrow, the command palette) opens it again.
 * Only an explicit choice writes it: the project switcher or the list's own
 * project filter. A link that names a project shows it without writing.
 */
const key = (user: string) => `vda.project.${user}`;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab of this browser chose a project.
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}
function read(user: string | undefined) {
  if (!user) return 'all';
  try {
    return localStorage.getItem(key(user)) || 'all';
  } catch {
    return 'all';
  }
}
/** Keep `project` (`all` for every project) as this person's choice. */
export function rememberProject(user: string | undefined, project: string) {
  if (!user) return;
  try {
    if (project === 'all') localStorage.removeItem(key(user));
    else localStorage.setItem(key(user), project);
  } catch {
    // Storage can be unavailable; the list then opens on all projects.
  }
  listeners.forEach((listener) => listener());
}
/** Forget this person's choice (they log out). */
export const forgetProject = (user: string | undefined) =>
  rememberProject(user, 'all');

/** This person's remembered project, or `all` when none was chosen or the
 * project is gone (or not one this person can see). */
export function useRememberedProject() {
  const user = useUser()?.id;
  const projects = useResource<{ items: Project[] }>('/projects');
  const stored = useSyncExternalStore(subscribe, () => read(user));
  const known =
    stored === 'all' ||
    !projects.data ||
    projects.data.items.some((project) => project.id === stored);
  return known ? stored : 'all';
}
/** Builds every link to the cluster list: on the remembered project unless
 * another is given. */
export function useClusterListPath() {
  const remembered = useRememberedProject();
  return useCallback(
    (project: string = remembered) => clusterListPath(project),
    [remembered],
  );
}
