// W22.3 review fixes. Each test fails on the code before its fix.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../src/api/errors';
import { QueryFailed } from '../src/features/console/console';

const held = (stale: boolean) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <QueryFailed
        error={new ApiError('approval_required', 'Needs approval', 409)}
        stale={stale}
        readOnly
        clusterId="c1"
        onRun={() => undefined}
        onEdit={() => undefined}
        onSchema={() => undefined}
        onCheck={() => undefined}
        onRequest={() => undefined}
      />
    </MemoryRouter>,
  );

describe('W22.3 fix: a Held answer after an edit', () => {
  it('points to no Request approval button it does not show', () => {
    const html = held(true);
    expect(html).not.toContain('Request approval');
    expect(html).not.toContain('Ask for approval');
    expect(html).toContain('A person must approve it before it runs.');
  });
  it('still asks for approval while the SQL is the SQL that was held', () => {
    const html = held(false);
    expect(html).toContain('>Request approval<');
    expect(html).toContain('Ask for approval, and say why.');
  });
});
