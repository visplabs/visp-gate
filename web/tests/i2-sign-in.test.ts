// I2: E12 the sign-in page gives a reason only from a fixed set; E06 the
// demo's commands.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEMO_AGENT, DEMO_START } from '../src/lib/demo';
import { SIGN_IN_REASONS, reasonOf } from '../src/lib/sign-in-reason';

describe('E12 sign-in reasons', () => {
  it('reads the two reasons the app passes', () => {
    expect(reasonOf({ reason: 'expired' })).toBe('expired');
    expect(reasonOf({ reason: 'signed_out', from: '/x' })).toBe('signed_out');
    expect(SIGN_IN_REASONS.expired).toBe('Your session ended. Sign in again.');
    expect(SIGN_IN_REASONS.signed_out).toBe('You signed out.');
  });
  it('reads nothing else as a reason', () => {
    for (const state of [
      null,
      undefined,
      'expired',
      {},
      { from: '/overview' },
      { reason: 'Call us now' },
      { reason: 'toString' },
      { reason: '__proto__' },
      { reason: ['expired'] },
    ])
      expect(reasonOf(state)).toBeUndefined();
  });
});

// E06: the demo card's commands are the guide's, word for word.
describe('E06 the demo commands', () => {
  const guide = readFileSync(
    fileURLToPath(new URL('../../docs/DEMO.md', import.meta.url)),
    'utf8',
  );
  it('both appear verbatim in docs/DEMO.md, each on its own line', () => {
    const lines = guide.split('\n');
    expect(lines).toContain(DEMO_START);
    expect(lines).toContain(DEMO_AGENT);
  });
});
