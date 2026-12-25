// Pure helpers that make the published copies of the docs link-safe.
const LINK = /(\]\()([^)\s]+)(\))/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Split a link target into a published doc name and an optional anchor.
// Returns null for targets that are not relative links to a sibling .md file.
export function siblingDoc(target) {
  if (target.startsWith('#') || SCHEME.test(target)) return null;
  const hash = target.indexOf('#');
  const path = hash === -1 ? target : target.slice(0, hash);
  const anchor = hash === -1 ? '' : target.slice(hash);
  if (!/^[A-Za-z0-9_.-]+\.md$/.test(path)) return { name: null, anchor };
  return { name: path.toLowerCase(), anchor };
}

// Apply fn to the text outside fenced code blocks, line by line.
function mapOutsideFences(content, fn) {
  let fenced = false;
  return content
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      return fenced ? line : fn(line);
    })
    .join('\n');
}

// Relative sibling .md names (lower case) linked from the content.
export function linkedDocs(content) {
  const names = [];
  mapOutsideFences(content, (line) => {
    for (const match of line.matchAll(LINK)) {
      const doc = siblingDoc(match[2]);
      if (doc?.name && !names.includes(doc.name)) names.push(doc.name);
    }
    return line;
  });
  return names;
}

// Rewrite relative links: published siblings get their lower-case name (anchor
// kept); every other relative link becomes plain text (link text only).
export function rewriteLinks(content, published) {
  return mapOutsideFences(content, (line) =>
    line.replace(/(\[(?:[^\]]|\\\])*\])\(([^)\s]+)\)/g, (all, text, target) => {
      if (target.startsWith('#') || SCHEME.test(target)) return all;
      const doc = siblingDoc(target);
      if (doc?.name && published.has(doc.name))
        return `${text}(${doc.name}${doc.anchor})`;
      return text.slice(1, -1);
    }),
  );
}

// Relative link targets in the content that do not point to a published file.
export function deadLinks(content, published) {
  const dead = [];
  mapOutsideFences(content, (line) => {
    for (const match of line.matchAll(LINK)) {
      const target = match[2];
      if (target.startsWith('#') || SCHEME.test(target)) continue;
      const doc = siblingDoc(target);
      if (!doc?.name || !published.has(doc.name)) dead.push(target);
    }
    return line;
  });
  return dead;
}

// Pictures (an HTML <img> on a line of its own) become Markdown pictures in
// the published copy, as the console's own Markdown renders no HTML:
// `![alt](images/name.png "880x550")`. The title holds the size the console
// shows the picture at (the width the doc asks for, the height in the same
// ratio), so the page keeps its place while the picture loads. A picture
// without alt text, outside docs/images, or whose size is unknown (size
// returns null) is dropped, as before. Returns the content and the pictures
// to publish beside it.
const IMG = /^<img\s[^>]*>\n(?:\n)?/gm;
export function publishImages(content, size) {
  const images = [];
  const out = content.replace(IMG, (tag) => {
    const attribute = (name) =>
      new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '';
    const src = attribute('src'),
      alt = attribute('alt').trim();
    const name = /^images\/([a-z0-9-]+\.png)$/.exec(src)?.[1];
    const natural = name ? size(name) : null;
    if (!name || !natural || !alt || /[[\]]/.test(alt)) return '';
    const width = Math.min(
      Number(attribute('width')) || natural.width,
      natural.width,
    );
    const height = Math.round((width * natural.height) / natural.width);
    if (!images.includes(name)) images.push(name);
    return `![${alt}](images/${name} "${width}x${height}")\n\n`;
  });
  return { content: out, images };
}

// The size of a PNG picture, from its header; null for anything else.
export function pngSize(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((byte, i) => bytes[i] !== byte))
    return null;
  if (String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
