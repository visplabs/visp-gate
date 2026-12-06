import { describe, expect, it } from 'vitest';
import {
  deadLinks,
  linkedDocs,
  pngSize,
  publishImages,
  rewriteLinks,
  // @ts-expect-error plain ESM script without types
} from '../scripts/docs-links.mjs';

const published = new Set(['api.md', 'security-model.md']);

describe('published docs links', () => {
  it('lower-cases published sibling links and keeps anchors', () => {
    const out = rewriteLinks(
      'See [x](SECURITY-MODEL.md#audit) now.',
      published,
    );
    expect(out).toBe('See [x](security-model.md#audit) now.');
  });
  it('turns unpublished and outside-docs links into plain text', () => {
    const src = '[a](DEPLOYMENT.md#x) and [b](../deploy/x.json)';
    expect(rewriteLinks(src, published)).toBe('a and b');
  });
  // I4 E10: a picture in docs/images is published as a Markdown picture
  // with the size it is shown at; any other picture is dropped.
  const sizes = (name: string) =>
    name === 'a.png' ? { width: 1760, height: 668 } : null;
  it('publishes a picture with its alt text and shown size', () => {
    const src =
      'Before.\n\n<img src="images/a.png" width="880" alt="A view">\n\nAfter.\n';
    expect(publishImages(src, sizes)).toEqual({
      content: 'Before.\n\n![A view](images/a.png "880x334")\n\nAfter.\n',
      images: ['a.png'],
    });
  });
  it('shows a picture without a width at its own size, never larger', () => {
    expect(
      publishImages('<img src="images/a.png" alt="A">\n', sizes).content,
    ).toBe('![A](images/a.png "1760x668")\n\n');
    expect(
      publishImages('<img src="images/a.png" width="4000" alt="A">\n', sizes)
        .content,
    ).toBe('![A](images/a.png "1760x668")\n\n');
  });
  it.each([
    ['no alt text', '<img src="images/a.png" width="880">'],
    ['an empty alt text', '<img src="images/a.png" alt=" ">'],
    ['a missing file', '<img src="images/b.png" alt="B">'],
    ['outside docs/images', '<img src="../a.png" alt="A">'],
    ['a link', '<img src="https://x.dev/images/a.png" alt="A">'],
    ['a bracket in the alt text', '<img src="images/a.png" alt="A [1]">'],
  ])('drops a picture with %s', (_, tag) => {
    expect(publishImages(`Before.\n\n${tag}\n\nAfter.\n`, sizes)).toEqual({
      content: 'Before.\n\nAfter.\n',
      images: [],
    });
  });
  it('reads the size of a PNG and nothing else', () => {
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
      0x44, 0x52, 0, 0, 0x06, 0xe0, 0, 0, 0x02, 0x9c,
    ]);
    expect(pngSize(png)).toEqual({ width: 1760, height: 668 });
    expect(pngSize(Uint8Array.from([...png].map((b, i) => (i ? b : 0))))).toBe(
      null,
    );
    expect(pngSize(png.subarray(0, 20))).toBe(null);
  });
  it('leaves schemes and pure anchors alone', () => {
    const src = '[a](https://x.dev/y.md) [b](mailto:a@b.c) [c](#top)';
    expect(rewriteLinks(src, published)).toBe(src);
  });
  it('ignores fenced code', () => {
    const src = '```\n[a](FOO.md)\n```';
    expect(rewriteLinks(src, published)).toBe(src);
    expect(linkedDocs(src)).toEqual([]);
  });
  it('lists linked docs and detects dead links', () => {
    expect(linkedDocs('[a](API.md#x) [b](../x.md) [c](API.md)')).toEqual([
      'api.md',
    ]);
    expect(deadLinks('[a](api.md) [b](other.md)', published)).toEqual([
      'other.md',
    ]);
  });
});
