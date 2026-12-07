import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The image's web stage (Dockerfile) sees only the documents it copies into
// /app/docs and the web folder. `npm run build` runs sync-docs there; it must
// succeed and publish exactly the committed mirror in public/docs, links and
// pictures included, so the image ships what the repository shows.
const web = resolve(__dirname, '..');
const root = resolve(web, '..');
const files = (dir: string, base = ''): string[] =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(dir, join(base, entry.name))
      : [join(base, entry.name)],
  );

describe('the documents in the Docker build', () => {
  it('sync-docs publishes the committed mirror from what the Dockerfile copies', () => {
    const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const stage = dockerfile.split(/^FROM /m)[1] ?? '';
    const copies = [...stage.matchAll(/^COPY (.+) \/app\/docs\/$/gm)].flatMap(
      (match) => match[1]!.split(/\s+/),
    );
    expect(copies.length).toBeGreaterThan(0);
    const app = join(web, 'node_modules', '.cache', 'docker-docs', 'app');
    rmSync(app, { recursive: true, force: true });
    mkdirSync(join(app, 'docs'), { recursive: true });
    for (const source of copies) {
      const from = join(root, source);
      cpSync(
        from,
        source.endsWith('/')
          ? join(app, 'docs')
          : join(app, 'docs', source.split('/').pop()!),
        { recursive: true },
      );
    }
    // What sync-docs reads and writes of the web folder.
    const stageWeb = join(app, 'web');
    for (const part of ['scripts', 'public/docs', '.prettierrc.json'])
      cpSync(join(web, part), join(stageWeb, part), { recursive: true });
    symlinkSync(join(web, 'node_modules'), join(stageWeb, 'node_modules'));
    execFileSync('node', ['scripts/sync-docs.mjs'], {
      cwd: stageWeb,
      stdio: 'pipe',
    });
    const mirror = join(web, 'public', 'docs');
    const built = join(stageWeb, 'public', 'docs');
    expect(files(built).sort()).toEqual(files(mirror).sort());
    for (const file of files(mirror))
      expect(
        readFileSync(join(built, file)).equals(
          readFileSync(join(mirror, file)),
        ),
        file,
      ).toBe(true);
    rmSync(app, { recursive: true, force: true });
  }, 60000);
});
