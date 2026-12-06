import { useId, useMemo, useState } from 'react';
import { actionArea, suggestActions } from '../../lib/audit';

/**
 * The audit log's action filter: a text field with its own list of action
 * names, grouped by area. Typing matches the start of a name among the
 * loaded events; choosing a name from the list (a click, or Enter) filters
 * the whole log by that exact name on the server.
 */
export function ActionFilter({
  value,
  names,
  onType,
  onPick,
  onLeave,
  describedBy,
}: {
  value: string;
  /** Every action name to offer. */
  names: readonly string[];
  onType: (text: string) => void;
  onPick: (name: string) => void;
  /** The focus left the field. */
  onLeave?: () => void;
  describedBy?: string;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const options = useMemo(() => suggestActions(names, value), [names, value]);
  const shown = open && options.length > 0;
  const optionId = (index: number) => `${id}-option-${index}`;
  const pick = (name: string) => {
    onPick(name);
    setOpen(false);
    setActive(-1);
  };
  const move = (step: number) => {
    if (!options.length) return;
    setOpen(true);
    const next =
      active < 0
        ? step > 0
          ? 0
          : options.length - 1
        : (active + step + options.length) % options.length;
    setActive(next);
    document
      .getElementById(optionId(next))
      ?.scrollIntoView({ block: 'nearest' });
  };
  return (
    <div className="action-filter">
      <input
        role="combobox"
        aria-label="Filter audit action"
        aria-describedby={describedBy}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={listId}
        aria-activedescendant={
          shown && active >= 0 ? optionId(active) : undefined
        }
        autoComplete="off"
        spellCheck={false}
        placeholder="Filter action, e.g. query"
        value={value}
        onChange={(event) => {
          onType(event.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        // After a pick the field keeps the focus: a click asks again.
        onClick={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setActive(-1);
          onLeave?.();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            move(event.key === 'ArrowDown' ? 1 : -1);
          } else if (event.key === 'Enter') {
            const chosen = shown && active >= 0 ? options[active] : undefined;
            // Enter on a whole name, typed (in any case) or chosen, filters
            // by it exactly.
            const typed = value.trim().toLowerCase();
            const name =
              chosen ?? names.find((known) => known.toLowerCase() === typed);
            if (name) {
              event.preventDefault();
              pick(name);
            }
          } else if (event.key === 'Escape' && shown) {
            // The first Escape closes the list; the next one is the page's.
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            setActive(-1);
          }
        }}
      />
      <div
        id={listId}
        role="listbox"
        aria-label="Audit actions"
        className="action-suggestions"
        hidden={!shown}
        // The field moves through the list; a list that scrolls is a tab
        // stop of its own otherwise, and Tab would end on a hidden list.
        tabIndex={-1}
        // A click on the list must not blur the field before it picks.
        onMouseDown={(event) => event.preventDefault()}
      >
        {groupByArea(options).map(({ area, items }, group) => (
          <div key={area} role="group" aria-labelledby={`${id}-area-${group}`}>
            <div
              id={`${id}-area-${group}`}
              role="presentation"
              className="action-area"
            >
              {area}
            </div>
            {items.map(({ name, index }) => (
              <div
                key={name}
                id={optionId(index)}
                role="option"
                aria-selected={index === active}
                className="action-option"
                onClick={() => pick(name)}
              >
                {name}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function groupByArea(options: readonly string[]) {
  const groups: { area: string; items: { name: string; index: number }[] }[] =
    [];
  options.forEach((name, index) => {
    const area = actionArea(name);
    const last = groups[groups.length - 1];
    if (last?.area === area) last.items.push({ name, index });
    else groups.push({ area, items: [{ name, index }] });
  });
  return groups;
}
