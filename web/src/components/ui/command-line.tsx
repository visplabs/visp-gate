import { Fragment } from 'react';
import { Copy } from 'lucide-react';
import { useCopy } from '../../lib/clipboard';
import { Button } from './index';

/** A shell command to copy: the command as it is typed, and a Copy button
 * that says what it copies. A long command wraps; it never scrolls the page
 * sideways. */
export function CommandLine({
  command,
  label,
}: {
  command: string;
  /** What the command does, for the button's name ("Copy the start
   * command"). */
  label: string;
}) {
  const copy = useCopy();
  return (
    <div className="command-line">
      <code>
        {/* A flag is never broken at its own hyphens ("--" / "follow"). */}
        {command.split(' ').map((word, index) => (
          <Fragment key={index}>
            {index > 0 && ' '}
            {word.startsWith('-') ? (
              <span className="command-flag">{word}</span>
            ) : (
              word
            )}
          </Fragment>
        ))}
      </code>
      <Button
        size="small"
        aria-label={`Copy ${label}`}
        onClick={() => void copy(command)}
      >
        <Copy size={14} aria-hidden />
        Copy
      </Button>
    </div>
  );
}
