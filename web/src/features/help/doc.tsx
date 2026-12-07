import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { BrandMark } from '../../components/ui/brand';
import { Skeleton } from '../../components/ui';
import { useMedia } from '../../lib/media';
import { headings, Markdown, parse } from '../../lib/markdown';
import { lastConsolePage } from '../../lib/page-title';
import { DOCS } from '../../lib/docs';

/** The documents the console publishes under /docs (see scripts/sync-docs.mjs). */
const NAME = /^[a-z0-9-]+$/;

/** A readable page for one of the console's Markdown documents. */
export function HelpDocument() {
  const { name = '' } = useParams();
  const narrow = useMedia('(max-width: 900px)');
  const valid = NAME.test(name);
  const doc = useQuery({
    queryKey: ['help', name],
    enabled: valid,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/docs/${name}.md`, { signal });
      const type = response.headers.get('content-type') ?? '';
      // The single-page fallback answers unknown paths with HTML.
      if (!response.ok || type.includes('text/html'))
        throw new Error('not found');
      return response.text();
    },
    staleTime: Infinity,
    retry: false,
  });
  const blocks = useMemo(() => parse(doc.data ?? ''), [doc.data]);
  const contents = useMemo(
    () => headings(blocks).filter((h) => h.level === 2 || h.level === 3),
    [blocks],
  );
  const missing = !valid || doc.isError;
  const title = missing
    ? 'Document not found'
    : (headings(blocks).find((h) => h.level === 1)?.text ?? 'Help');
  useEffect(() => {
    document.title = `${title} — visp gate docs`;
  }, [title]);
  // Where the back link goes, decided on arrival: the console page this
  // tab showed last (the console keeps it, as the gateway sends no
  // referrer), also after moving to another document; or the console
  // itself when the document was opened on its own (a new tab, a bookmark).
  const [back] = useState(lastConsolePage);
  const missingHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (missing) missingHeading.current?.focus();
  }, [missing]);
  useEffect(() => {
    // Jump to the linked section once the document is on the page.
    const id = decodeURIComponent(location.hash.slice(1));
    if (doc.data && id) document.getElementById(id)?.scrollIntoView();
  }, [doc.data]);
  const links = (
    <ol>
      {contents.map((heading) => (
        <li key={heading.id} data-level={heading.level}>
          <a
            href={`#${heading.id}`}
            // A section is a place in this document, not a step back: the
            // address changes in place, so Back leaves the document.
            onClick={(event) => {
              event.preventDefault();
              history.replaceState(history.state, '', `#${heading.id}`);
              document.getElementById(heading.id)?.scrollIntoView();
            }}
          >
            {heading.text.replace(/`/g, '')}
          </a>
        </li>
      ))}
    </ol>
  );
  return (
    <div className="help-page">
      <HelpHeader back={back} />
      {missing ? (
        <main className="help-body">
          <section className="empty missing-page" aria-labelledby="doc-missing">
            <h1 id="doc-missing" ref={missingHeading} tabIndex={-1}>
              Document not found
            </h1>
            <p>Check the address, or open the documents from Settings.</p>
            <Link className="button primary" to="/settings?tab=general">
              Open Settings
            </Link>
          </section>
        </main>
      ) : doc.isPending ? (
        <main className="help-body">
          <Skeleton />
        </main>
      ) : (
        <div className="help-layout">
          {contents.length > 1 && (
            <nav className="help-toc" aria-label="On this page">
              {narrow ? (
                <details>
                  <summary>On this page</summary>
                  {links}
                </details>
              ) : (
                <>
                  <strong>On this page</strong>
                  {links}
                </>
              )}
            </nav>
          )}
          <main className="help-body markdown">
            <Markdown blocks={blocks} />
          </main>
        </div>
      )}
    </div>
  );
}

function HelpHeader({ back }: { back: string | null }) {
  return (
    <header className="help-header">
      <Link to={back ?? '/overview'} className="help-back">
        <ArrowLeft size={16} />
        {back ? 'Back to the console' : 'Open the console'}
      </Link>
      <span className="help-brand">
        <BrandMark size={20} />
        visp gate docs
      </span>
    </header>
  );
}

/** Every document the console publishes, from the user menu (I4 E10). */
export function HelpIndex() {
  const [back] = useState(lastConsolePage);
  useEffect(() => {
    document.title = 'Documentation — visp gate docs';
  }, []);
  return (
    <div className="help-page">
      <HelpHeader back={back} />
      <main className="help-body markdown help-index">
        <h1>Documentation</h1>
        <ul>
          {DOCS.map((doc) => (
            <li key={doc.name}>
              <Link to={`/help/${doc.name}`}>{doc.title}</Link>
              <p>{doc.summary}</p>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
