import { ApiError } from '../api/errors';

/**
 * Why a page has nothing to show, from the gateway's answer: `missing` for
 * a thing that does not exist (404) or an address that names none (400, an
 * id that is not one), `forbidden` for one this person may not open (403).
 * `null` for any other failure, which a retry may fix.
 */
export function missingKind(error: unknown): 'missing' | 'forbidden' | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 403) return 'forbidden';
  return error.status === 404 || error.status === 400 ? 'missing' : null;
}
/** Retrying cannot help: there is nothing there for this person. */
export const isMissing = (error: unknown) => missingKind(error) !== null;
