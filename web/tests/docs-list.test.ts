import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DOCS } from '../src/lib/docs';
import { parse } from '../src/lib/markdown';

// The documentation index, the palette and the user menu list DOCS: it must
// name every published document, by the title the document itself shows.
describe('the list of published documents', () => {
  const dir = new URL('../public/docs/', import.meta.url);
  const files = readdirSync(dir).filter((file) => file.endsWith('.md'));
  it('names each published document once', () => {
    expect(DOCS.map((doc) => `${doc.name}.md`).sort()).toEqual(files.sort());
  });
  it.each(DOCS.map((doc) => [doc.name, doc.title]))(
    '%s is titled as its first heading',
    (name, title) => {
      const blocks = parse(readFileSync(new URL(`${name}.md`, dir), 'utf8'));
      const first = blocks.find((block) => block.kind === 'heading');
      expect(first).toMatchObject({ level: 1, text: title });
    },
  );
  it('every published picture is on disk', () => {
    for (const file of files) {
      for (const block of parse(readFileSync(new URL(file, dir), 'utf8')))
        if (block.kind === 'image')
          expect(
            readdirSync(new URL('images/', dir)),
            `${file}: ${block.src}`,
          ).toContain(block.src.replace('/docs/images/', ''));
    }
  });
});

// I4 E10: the reader shows a published picture, and nothing else that
// looks like one.
describe('Markdown pictures', () => {
  it('reads a picture on its own line, with its size', () => {
    for (const quote of ['"', "'"])
      expect(
        parse(
          `Text.\n\n![A wide view](images/a-b.png ${quote}880x334${quote})\n`,
        ),
      ).toEqual([
        { kind: 'paragraph', text: 'Text.' },
        {
          kind: 'image',
          alt: 'A wide view',
          src: '/docs/images/a-b.png',
          width: 880,
          height: 334,
        },
      ]);
  });
  it('ends a paragraph at a picture', () => {
    expect(
      parse('One\n![A](images/a.png "1x1")').map((block) => block.kind),
    ).toEqual(['paragraph', 'image']);
  });
  it.each([
    '![](images/a.png "1x1")',
    '![A](https://x.dev/a.png "1x1")',
    '![A](../images/a.png "1x1")',
    '![A](images/a.svg "1x1")',
    '![A](images/a.png)',
    '![A](images/a.png "1x1") more',
  ])('is not a picture: %s', (line) => {
    expect(parse(line).map((block) => block.kind)).toEqual(['paragraph']);
  });
});
