import { useEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { usePageTitle } from '../lib/page-title';

/** A page with nothing to show: one heading that takes the focus and names
 * the browser tab, why, and the way on. */
export function MissingPage({
  title,
  children,
  action,
  className = '',
}: {
  title: string;
  children: ReactNode;
  action: ReactNode;
  className?: string;
}) {
  usePageTitle(title);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      className={`empty missing-page ${className}`}
      aria-labelledby="missing-title"
    >
      <h1 id="missing-title" ref={heading} tabIndex={-1}>
        {title}
      </h1>
      <p>{children}</p>
      {action}
    </section>
  );
}

/** An address the console does not know. */
export function NotFound() {
  return (
    <MissingPage
      title="Page not found"
      action={
        <Link className="button primary" to="/overview">
          Back to overview
        </Link>
      }
    >
      Check the address, or return to your workspace.
    </MissingPage>
  );
}
