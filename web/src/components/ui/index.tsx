import * as Dialog from '@radix-ui/react-dialog';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import { usePopoverLayer } from '../../lib/popover-layer';
import * as Select from '@radix-ui/react-select';
import * as Tooltip from '@radix-ui/react-tooltip';
import * as Tabs from '@radix-ui/react-tabs';
import {
  ChevronDown,
  Check,
  X,
  AlertTriangle,
  AlertCircle,
  Inbox,
  MoreHorizontal,
} from 'lucide-react';
import {
  Component,
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  isValidElement,
  cloneElement,
  type ReactElement,
  type ReactNode,
  type CSSProperties,
  type ButtonHTMLAttributes,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { latencyText, message } from '../../lib/utils';
/** Shared actions; icon-only actions use the same ghost and tooltip treatment. */
export function Button({
  variant = 'secondary',
  className = '',
  size = 'default',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  size?: 'default' | 'small';
}) {
  const icon = !!props['aria-label'] && isValidElement(props.children);
  const button = (
    <button
      type="button"
      {...props}
      className={`button ${icon ? 'ghost icon-button' : variant} ${size} ${className}`}
    />
  );
  return icon ? <Tip text={String(props['aria-label'])}>{button}</Tip> : button;
}
/** Boolean control with native keyboard behavior and explicit accessible state. */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="switch"
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}
export function SwitchRow({
  label,
  description,
  ...props
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="switch-row">
      <div>
        {label}
        {description && <small>{description}</small>}
      </div>
      <Switch label={label} {...props} />
    </div>
  );
}
/**
 * A segment's or tab's label that keeps room for its own bold, so the
 * chosen one, drawn bold, does not widen its column and move the others.
 * Plain words only; a label with a count gives each part its own (the
 * count's room changes only when its number of digits does).
 */
export function SteadyLabel({ children }: { children: ReactNode }) {
  return typeof children === 'string' ? (
    <span className="steady-label" data-label={children}>
      {children}
    </span>
  ) : (
    <>{children}</>
  );
}
/** View/filter selector; arrow keys move selection and the ink-free surface slides. */
export function SegmentedControl({
  value,
  onChange,
  items,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  items: { value: string; label: ReactNode; accessibleLabel?: string }[];
  label: string;
}) {
  const selected = Math.max(
    0,
    items.findIndex((item) => item.value === value),
  );
  return (
    <div
      className="segmented"
      role="group"
      aria-label={label}
      style={
        {
          '--segment-count': items.length,
          '--segment-index': selected,
        } as CSSProperties
      }
    >
      {items.map((item, index) => (
        <button
          type="button"
          key={item.value}
          aria-label={item.accessibleLabel}
          aria-pressed={value === item.value}
          tabIndex={index === selected ? 0 : -1}
          onClick={() => onChange(item.value)}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))
              return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : (index +
                      (event.key === 'ArrowRight' ? 1 : -1) +
                      items.length) %
                    items.length;
            onChange(items[next]!.value);
            (
              event.currentTarget.parentElement?.children[next] as HTMLElement
            )?.focus();
          }}
        >
          <SteadyLabel>{item.label}</SteadyLabel>
        </button>
      ))}
    </div>
  );
}
/**
 * Names the account a password form belongs to, for browsers and password
 * managers. It has no name, so the form never submits it.
 */
export function AccountName({ email }: { email: string | undefined }) {
  return (
    <input
      type="email"
      autoComplete="username"
      value={email ?? ''}
      readOnly
      hidden
      tabIndex={-1}
      aria-hidden="true"
    />
  );
}
/** Row commands share a quiet disclosure; destructive actions confirm in their caller. */
export function RowMenu({
  label,
  items,
}: {
  label: string;
  items: {
    label: string;
    onSelect: () => void;
    disabled?: boolean;
    /** Destroys something (after a confirmation): shown in risk colour. */
    danger?: boolean;
  }[];
}) {
  const layer = usePopoverLayer();
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <Button variant="ghost" className="row-menu" aria-label={label}>
          <MoreHorizontal size={16} />
        </Button>
      </Dropdown.Trigger>
      <Dropdown.Portal container={layer}>
        <Dropdown.Content className="dropdown" align="end">
          {items.map((item) => (
            <Dropdown.Item
              key={item.label}
              disabled={item.disabled}
              data-danger={item.danger || undefined}
              onSelect={item.onSelect}
            >
              {item.label}
            </Dropdown.Item>
          ))}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}
/** How many dialogs this one opens over: a dialog opened from a dialog,
 * such as a confirmation, puts its backdrop over the one below. */
const ModalDepth = createContext(0);
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  wide = false,
  drawer = false,
  className = '',
  closeLabel = 'Close dialog',
  dismissible = true,
  initialFocus,
  returnFocusTo,
  top = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  wide?: boolean;
  drawer?: boolean;
  closeLabel?: string;
  className?: string;
  /** False while the dialog shows something that cannot be shown again:
   * Escape, a click outside and the close button do nothing, so only a
   * button inside the dialog can close it. */
  dismissible?: boolean;
  /** A selector for the element to focus on open, when the dialog was
   * opened to use it (such as a search box); the dialog itself otherwise. */
  initialFocus?: string;
  /** Where focus goes on close when nothing had focus when it opened. */
  returnFocusTo?: () => HTMLElement | null;
  /** Above every other dialog, nested or not, under tooltips (150) and
   * toasts (200): for the session dialog, mounted at the shell outside the
   * others. Its backdrop stays where it was, so what it covers looks as
   * before. */
  top?: boolean;
}) {
  const stay = (event: Event) => {
    if (!dismissible) event.preventDefault();
  };
  const depth = useContext(ModalDepth);
  const layer = (base: number) =>
    depth ? { zIndex: base + 2 * depth } : undefined;
  const opener = useRef<{
    element: HTMLElement | null;
    fallback: HTMLElement | null;
    recorded: boolean;
    page?: string;
  }>({ element: null, fallback: null, recorded: false });
  // Remember what had focus when the dialog opened: focus goes back there.
  // Recorded once, during the render that opens it, before the dialog
  // moves focus into itself (later renders would see its own field).
  if (open && !opener.current.recorded) {
    const element =
      openerOf(document.activeElement) ?? returnFocusTo?.() ?? null;
    opener.current = {
      element,
      fallback: focusFallback(element),
      recorded: true,
      page: pageOf(window.location),
    };
  }
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" style={layer(90)} />
        <Dialog.Content
          className={`dialog ${wide ? 'wide' : ''} ${drawer ? 'drawer' : ''} ${className}`}
          style={top ? { zIndex: 141 } : layer(91)}
          // Without a description, nothing repeats the title for screen readers.
          {...(description ? {} : { 'aria-describedby': undefined })}
          onEscapeKeyDown={stay}
          onPointerDownOutside={stay}
          onInteractOutside={stay}
          onOpenAutoFocus={(event) => {
            // Focus the dialog itself: auto-focusing the close button opens its
            // tooltip, which then swallows the first Escape.
            event.preventDefault();
            const dialog = event.currentTarget as HTMLElement;
            const target = initialFocus
              ? dialog.querySelector<HTMLElement>(initialFocus)
              : null;
            (target ?? dialog).focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const { element, fallback, page } = opener.current;
            opener.current = { element: null, fallback: null, recorded: false };
            // The dialog led to another page (a palette choice, a deleted
            // cluster, Back): that page's heading takes the focus.
            if (page !== pageOf(window.location)) {
              focusPage({ take: true });
              return;
            }
            // The control that opened the dialog is gone or hidden (a menu
            // item, a page left behind, a sidebar link a narrower window
            // hides): the dialog's own way back, or the page, unless the
            // page has already placed the focus itself.
            const gone =
              !element?.isConnected ||
              element.getClientRects().length === 0 ||
              getComputedStyle(element).visibility === 'hidden';
            const active = document.activeElement;
            if (
              gone &&
              active &&
              active !== document.body &&
              active.isConnected &&
              !(event.currentTarget as Element).contains(active)
            )
              return;
            // First the stable place of the control's own area, when the
            // page has one and still shows it.
            const place = !gone
              ? element
              : fallback?.isConnected
                ? fallback
                : (returnFocusTo?.() ?? null);
            if (place) returnFocus(place, fallback);
            else focusPage();
          }}
        >
          <div className="dialog-heading">
            <div>
              <Dialog.Title>{title}</Dialog.Title>
              {description && (
                <Dialog.Description className="muted">
                  {description}
                </Dialog.Description>
              )}
            </div>
            {dismissible && (
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="button ghost icon-button default"
                  aria-label={closeLabel}
                  title={closeLabel}
                >
                  <X size={18} />
                </button>
              </Dialog.Close>
            )}
          </div>
          <ModalDepth.Provider value={depth + 1}>
            {children}
          </ModalDepth.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
// A control that can take the focus: on the page, not disabled, drawn, and
// not hidden. A hidden one (the phone's closed sidebar is
// `visibility: hidden`, moved aside) still has a box, but the browser
// refuses it the focus, which would then fall to the page. A control that
// is only `aria-disabled` (busy) keeps focus by design: it says it is busy
// and ignores clicks, but it can still be focused.
const usable = (element: HTMLElement | null): element is HTMLElement =>
  !!element &&
  element.isConnected &&
  !element.matches(':disabled') &&
  element.getClientRects().length > 0 &&
  getComputedStyle(element).visibility !== 'hidden';
/**
 * Give focus back to the control that opened a dialog. The action the dialog
 * confirmed may then remove or disable that control (a request that was
 * withdrawn has no Withdraw button); for a few seconds, focus that would be
 * lost moves to a stable place nearby instead of to the page itself.
 */
/** The control a dialog gives the focus back to. A menu item is gone once
 * its menu closes: the button that opened the menu stands in for it. */
function openerOf(active: Element | null) {
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  const trigger = active
    .closest('[role="menu"]')
    ?.getAttribute('aria-labelledby');
  return (trigger && document.getElementById(trigger)) || active;
}
/**
 * The page's heading takes the focus, or the page itself; never `<body>`.
 * It is the one rule for a change of page (`take`: the new page takes the
 * focus from the link that was used, unless the page has put it in itself,
 * such as on a linked row, or a dialog or menu still holds it), and the
 * last place for focus that nothing nearer can take (a dialog whose opener
 * is gone). A heading in `[data-loading-page]` stands in while the page
 * loads: a new page waits for its own, and lost focus rests on the stand-in
 * meanwhile. For a few seconds, focus that the page loses as it swaps its
 * heading or the content that had it goes to the heading, until the person
 * presses a key or a button. Returns a function that stops watching.
 */
export function focusPage({ take = false }: { take?: boolean } = {}) {
  let held: HTMLElement | null = null,
    taking = take;
  const place = () => {
    const main = document.getElementById('main-content');
    if (!main) return;
    const active = document.activeElement;
    const lost = !active || active === document.body;
    const heading = main.querySelector<HTMLElement>('h1');
    const loading = !!heading?.closest('[data-loading-page]');
    if (taking) {
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (!lost && active !== held && main.contains(active)) {
        taking = false;
        return;
      }
      if (loading && !lost) return;
      taking = loading;
    } else {
      const stale =
        !!held &&
        active === held &&
        (!usable(held) ||
          (!loading &&
            held !== heading &&
            !!held.closest('[data-loading-page]')));
      if (!lost && !stale) return;
    }
    held = heading ?? main;
    if (!held.hasAttribute('tabindex')) held.tabIndex = -1;
    held.focus({ preventScroll: true });
  };
  place();
  const watch = new MutationObserver(place);
  watch.observe(document.body, { subtree: true, childList: true });
  const stop = () => {
    watch.disconnect();
    clearTimeout(timer);
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('pointerdown', stop, true);
  };
  window.addEventListener('keydown', stop, true);
  window.addEventListener('pointerdown', stop, true);
  // A new page may still have to load its code and data.
  const timer = setTimeout(stop, take ? 10000 : 4000);
  return stop;
}
/** The page an address shows, as far as the focus is concerned: its path,
 * and on the pages whose address names what they show, that name (an agent
 * or the connect wizard on Agents, the cluster on the console). A tab, a
 * filter or a linked row is not another page. */
export function pageOf({
  pathname,
  search,
}: {
  pathname: string;
  search: string;
}) {
  const params = new URLSearchParams(search);
  const named: Record<string, string[]> = {
    '/agents': ['agent', 'connect'],
    '/console': ['cluster_id'],
  };
  return [
    pathname,
    ...(named[pathname] ?? []).map((key) => `${key}=${params.get(key)}`),
  ].join(' ');
}
/** The stable place near `element` that focus falls back to. */
function focusFallback(element: HTMLElement | null) {
  const area = element?.closest<HTMLElement>('[data-focus-return]');
  return (
    area?.querySelector<HTMLElement>('[data-focus-target]') ?? area ?? null
  );
}
/**
 * Keep focus near `element` (the control a person just used) while the screen
 * changes under it: when an action removes or disables the control, focus
 * moves to the stable place nearby instead of to the page itself.
 */
export function keepFocus(element: Element | null) {
  const control = element instanceof HTMLElement ? element : null;
  returnFocus(control, focusFallback(control));
}
function returnFocus(
  element: HTMLElement | null,
  fallback: HTMLElement | null,
) {
  const area = fallback?.closest<HTMLElement>('[data-focus-return]') ?? null;
  // Focus waits on the fallback while the control is only disabled for a
  // moment (busy), and goes back to it when it is enabled again.
  let parked = false;
  const rescue = () => {
    const active = document.activeElement;
    if (parked && active === fallback && usable(element)) {
      parked = false;
      focusQuietly(element);
      return;
    }
    // Focus is lost when it is on the page, on the control that can no
    // longer take it, or on a container around this area: a click on a
    // control that just became disabled moves focus to its nearest
    // focusable ancestor.
    const lost =
      !active ||
      active === document.body ||
      (active === element && !usable(element)) ||
      (!!area && active !== area && active.contains(area));
    // Focus the person moved elsewhere themselves is left alone.
    if (!lost || usable(element)) return;
    if (fallback?.isConnected) {
      focusQuietly(fallback);
      parked = true;
    }
  };
  if (usable(element)) focusQuietly(element);
  else rescue();
  const watch = new MutationObserver(rescue);
  watch.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['disabled', 'aria-disabled'],
  });
  document.addEventListener('focusin', rescue);
  setTimeout(() => {
    watch.disconnect();
    document.removeEventListener('focusin', rescue);
  }, 4000);
}
export function Confirm({
  open,
  onOpenChange,
  title,
  description,
  onConfirm,
  busy = false,
  busyLabel = 'Working…',
  confirmLabel,
  disabled = false,
  disabledReason,
  children,
  danger = false,
  returnFocusTo,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  title: string;
  description: string;
  onConfirm: () => void;
  busy?: boolean;
  /** Shown on the confirm button while `busy`. */
  busyLabel?: string;
  /** What the confirm button does, such as "Delete cluster": never a bare
   * "Confirm". */
  confirmLabel: string;
  /** Not ready to confirm yet (something must be typed first). The button
   * keeps its words; only `busy` changes them. */
  disabled?: boolean;
  /** Why the button waits while `disabled`, said beside it and to screen
   * readers as it changes. */
  disabledReason?: string;
  children?: ReactNode;
  /** A destructive action: the confirm button takes the risk colour, and
   * the focus starts on Cancel, so Enter alone does not destroy. */
  danger?: boolean;
  /** Where focus goes on close when the confirmation took away the control
   * that opened it. */
  returnFocusTo?: () => HTMLElement | null;
}) {
  const reasonId = useId();
  // One confirmation per click: a double click cannot confirm twice before
  // the caller has re-rendered with `busy`. The guard opens again when the
  // dialog opens again, when `busy` ends, or shortly after a confirmation
  // that never became busy.
  const fired = useRef(false);
  const busyNow = useRef(busy);
  useEffect(() => {
    if (busyNow.current && !busy) fired.current = false;
    busyNow.current = busy;
  }, [busy]);
  useEffect(() => {
    if (open) fired.current = false;
  }, [open]);
  const confirm = () => {
    if (fired.current || busy || disabled) return;
    fired.current = true;
    setTimeout(() => {
      if (!busyNow.current) fired.current = false;
    }, 600);
    onConfirm();
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      initialFocus={danger ? '[data-confirm-cancel]' : undefined}
      returnFocusTo={returnFocusTo}
    >
      {children}
      {disabledReason && (
        <p id={reasonId} className="muted confirm-reason" role="status">
          {disabled && !busy ? disabledReason : ''}
        </p>
      )}
      <div className="dialog-actions">
        <Button data-confirm-cancel onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          disabled={busy || disabled}
          variant={danger ? 'danger' : 'primary'}
          aria-describedby={
            disabledReason && disabled && !busy ? reasonId : undefined
          }
          onClick={confirm}
        >
          {busy ? busyLabel : confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}
export function Picker({
  value,
  onChange,
  options,
  label,
  placeholder = 'Choose…',
  disabled = false,
  emptyText = 'Nothing to choose from',
  id,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  label: string;
  placeholder?: string;
  disabled?: boolean;
  /** Said in the open list when it has no options. */
  emptyText?: string;
  /** For the button that opens the list: its id, the text that describes
   * it (a Field's hint) and whether its value is wrong. */
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  return (
    <Select.Root value={value} onValueChange={onChange} disabled={disabled}>
      <Select.Trigger
        className="select"
        aria-label={label}
        id={id}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
      >
        <Select.Value placeholder={placeholder} />
        <Select.Icon>
          <ChevronDown size={14} />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="select-content" position="popper">
          <Select.Viewport>
            {/* An empty list says why, as an option that cannot be
                chosen: a list holds options only. */}
            {options.length === 0 && (
              <Select.Item
                className="select-item select-empty"
                value="__empty__"
                disabled
              >
                <Select.ItemText>{emptyText}</Select.ItemText>
              </Select.Item>
            )}
            {options.map((option) => (
              <Select.Item
                className="select-item"
                key={option.value}
                value={option.value}
              >
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator>
                  <Check size={14} />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
/** The element being given focus back by a closing dialog: its tooltip stays
 * closed, so it does not cover the controls next to it. */
let quietFocus: HTMLElement | null = null;
function focusQuietly(element: HTMLElement) {
  quietFocus = element;
  element.focus();
  quietFocus = null;
}
type DescribedProps = { 'aria-describedby'?: string };
/** A tooltip's trigger that keeps only its own description. Radix adds the
 * tip's id to any `aria-describedby` it finds, on the trigger and on its
 * child, so the id is taken off here, after Radix has merged the props. */
function OwnDescription({
  element,
  ...props
}: DescribedProps & { element: ReactElement<DescribedProps> }) {
  return cloneElement(element, {
    ...props,
    'aria-describedby': element.props['aria-describedby'],
  });
}
export function Tip({
  text,
  children,
  steady,
  said,
}: {
  text: string;
  children: ReactNode;
  /** Stays open while its trigger has the focus, also when the page or a
   * table scrolls to show it (a tab stop below the fold or off to the side
   * on a phone); Escape, leaving it, blur or another tip opening closes
   * it. */
  steady?: boolean;
  /** The trigger's own words or description already say the tip's text to
   * a screen reader: the tip is for the eyes only, so it is not heard
   * twice. */
  said?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const dismissed = useRef(false);
  const shown = useRef(false);
  useLayoutEffect(() => {
    shown.current = open;
  });
  // One tip at a time: one shown for the focus gives way to one opened by
  // the pointer (it opens again when the focus comes back).
  useEffect(() => {
    if (!steady) return;
    const other = () => {
      if (!shown.current) return;
      dismissed.current = true;
      setOpen(false);
    };
    document.addEventListener('tooltip.open', other);
    return () => document.removeEventListener('tooltip.open', other);
  }, [steady]);
  // The trigger is the child (asChild), whatever element it is.
  const trigger = useRef<HTMLButtonElement | null>(null);
  const state = steady
    ? {
        open,
        onOpenChange: (next: boolean) => {
          // Radix closes a tooltip when anything around it scrolls.
          if (
            !next &&
            !dismissed.current &&
            trigger.current &&
            trigger.current === document.activeElement
          )
            return;
          setOpen(next);
        },
      }
    : {};
  return (
    <Tooltip.Root {...state}>
      <Tooltip.Trigger
        asChild
        ref={trigger}
        onFocus={(event) => {
          dismissed.current = false;
          // Radix skips opening when the event is already handled.
          if (event.currentTarget === quietFocus) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            dismissed.current = true;
            setOpen(false);
          }
        }}
      >
        {said && isValidElement<DescribedProps>(children) ? (
          <OwnDescription {...children.props} element={children} />
        ) : (
          children
        )}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tooltip" sideOffset={5}>
          {text}
          <Tooltip.Arrow />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
export function TabBar({
  children,
  value,
  onChange,
  items,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  items: { value: string; label: ReactNode }[];
  children: ReactNode;
  className?: string;
}) {
  return (
    // A tab opens on a click, Enter or Space, not when it only gets the
    // focus: arrow keys move between tabs without leaving the page, a page
    // that asks before it is left gets focus back on a tab without asking
    // again, and one click makes one history entry.
    <Tabs.Root
      className={className}
      value={value}
      onValueChange={onChange}
      activationMode="manual"
    >
      <Tabs.List
        className="tabs"
        aria-label="Views"
        style={
          {
            '--segment-count': items.length,
            '--segment-index': Math.max(
              0,
              items.findIndex((item) => item.value === value),
            ),
          } as CSSProperties
        }
      >
        {items.map((item) => (
          <Tabs.Trigger key={item.value} value={item.value} className="tab">
            <SteadyLabel>{item.label}</SteadyLabel>
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      <Tabs.Content value={value} className="tab-content">
        {children}
      </Tabs.Content>
    </Tabs.Root>
  );
}
export function Badge({
  children,
  tone = 'neutral',
  className = '',
  variant = 'neutral',
}: {
  children: ReactNode;
  variant?: 'neutral' | 'verdict' | 'status';
  tone?: string;
  className?: string;
}) {
  const label =
    typeof children === 'string'
      ? children.charAt(0).toUpperCase() + children.slice(1)
      : children;
  return (
    <span className={`badge ${tone} ${className}`} data-variant={variant}>
      {label}
    </span>
  );
}
/** Where something runs, the same on every screen: a square slate tag that
 * never looks like a verdict; production is ink-filled with a hazard cap so
 * it is never missed. */
export function EnvBadge({ environment }: { environment: string }) {
  return (
    <span className="env-mark" data-environment={environment}>
      {environment.charAt(0).toUpperCase() + environment.slice(1)}
    </span>
  );
}
/** How long something took: "186 ms", or "<1 ms" under a millisecond,
 * which a screen reader hears as "less than 1 millisecond". Nothing when
 * it was not measured. */
export function Duration({ ms }: { ms: number | null | undefined }) {
  const text = latencyText(ms);
  if (!text) return null;
  if (text !== '<1 ms') return <>{text}</>;
  return (
    <>
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">less than 1 millisecond</span>
    </>
  );
}
export function HealthBadge({
  status,
  latency,
}: {
  status: string;
  latency?: number | null;
}) {
  return (
    <span className={`health ${status}`}>
      <i />
      {status}
      {latencyText(latency) && (
        <span className="muted">
          <Duration ms={latency} />
        </span>
      )}
    </span>
  );
}
/** Neutral engine monograms; raw discovery engine names retain MariaDB identity. */
export function EngineIcon({ engine }: { engine: string }) {
  const label = engine.includes('mariadb')
    ? 'MariaDB'
    : engine.includes('postgres')
      ? 'PostgreSQL'
      : 'MySQL';
  return (
    <span className="engine-icon" title={label} role="img" aria-label={label}>
      {label === 'MariaDB' ? 'MA' : label === 'PostgreSQL' ? 'PG' : 'MY'}
    </span>
  );
}
export function Empty({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <Inbox size={16} strokeWidth={1.5} aria-hidden="true" />
      <h2>{title}</h2>
      <p>{description}</p>
      {action}
    </div>
  );
}
/** A message that says what is wrong with what was entered. Neutral like all
 * feedback (colour is kept for risk), told apart by its icon and weight, and
 * announced when it appears. */
export function FormError({
  children,
  id,
}: {
  children: ReactNode;
  id?: string;
}) {
  return (
    <p className="form-error" role="alert" id={id}>
      <AlertCircle size={16} strokeWidth={1.5} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
export function Skeleton() {
  return (
    <div
      role="status"
      aria-label="Loading"
      aria-busy="true"
      className="skeleton-group"
    >
      <div className="skeleton heading" />
      {[1, 2, 3, 4].map((i) => (
        <div className="skeleton" key={i} />
      ))}
    </div>
  );
}
export function ErrorPanel({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  const cache = useQueryClient();
  return (
    <div className="callout danger" role="alert">
      <AlertTriangle size={18} />
      <div>
        <strong>Unable to complete this request</strong>
        <p>{message(error)}</p>
        <Button
          onClick={
            retry ?? (() => void cache.invalidateQueries({ queryKey: ['api'] }))
          }
        >
          Try again
        </Button>
      </div>
    </div>
  );
}
export class RouteBoundary extends Component<
  { children: ReactNode },
  { error: unknown }
> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  render() {
    return this.state.error ? (
      <ErrorPanel
        error={this.state.error}
        retry={() => this.setState({ error: null })}
      />
    ) : (
      this.props.children
    );
  }
}
export function Field({
  label,
  children,
  hint,
  group = false,
  titleFor,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  /** Set for groups of buttons (segmented controls, chips): a <label>
   * would name and click-activate the first button instead of labelling the
   * group. */
  group?: boolean;
  /** The id of the box in a group that a click on the title goes to. */
  titleFor?: string;
}) {
  const id = useId();
  const control =
    hint && isValidElement<{ 'aria-describedby'?: string }>(children)
      ? cloneElement(children, {
          'aria-describedby': [children.props['aria-describedby'], id]
            .filter(Boolean)
            .join(' '),
        })
      : children;
  const Wrapper = group ? 'div' : 'label';
  return (
    <div className="field">
      <Wrapper className={group ? 'field-group' : undefined}>
        {titleFor ? (
          <label htmlFor={titleFor} aria-hidden>
            {label}
          </label>
        ) : (
          <span aria-hidden={group || undefined}>{label}</span>
        )}
        {control}
      </Wrapper>
      {hint && <small id={id}>{hint}</small>}
    </div>
  );
}
export function ChipInput({
  value,
  onChange,
  label,
  help,
  validate,
  invalid,
  describedBy,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  label: string;
  help?: string;
  validate?: (value: string) => boolean;
  /** The list cannot be saved as it is; `describedBy` names the reason. */
  invalid?: boolean;
  describedBy?: string;
}) {
  const inputId = useId();
  return (
    // A group: a click on a <label> around it all would press its first
    // button, which removes a value. The title leads to the box instead.
    <Field label={label} hint={help} group titleFor={inputId}>
      <div className="chips" role="group" aria-label={label}>
        {value.map((chip, i) => {
          const wrong = !!validate && !validate(chip);
          return (
            <span
              className={`chip ${wrong ? 'invalid' : ''}`}
              key={`${chip}-${i}`}
            >
              {/* Marked by a sign and words, not by colour alone. */}
              {wrong && <AlertCircle size={12} aria-hidden="true" />}
              {chip}
              {wrong && <span className="sr-only"> (not valid)</span>}
              <button
                type="button"
                aria-label={`Remove ${chip}`}
                onClick={() =>
                  onChange(value.filter((_, index) => i !== index))
                }
              >
                <X size={12} />
              </button>
            </span>
          );
        })}
        <input
          id={inputId}
          aria-label={`Add ${label}`}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          placeholder="Type and press Enter"
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ',') {
              event.preventDefault();
              const text = event.currentTarget.value.trim().replace(/,$/, '');
              if (text && !value.includes(text)) onChange([...value, text]);
              event.currentTarget.value = '';
            }
          }}
          onBlur={(event) => {
            const text = event.currentTarget.value.trim();
            if (text && !value.includes(text)) onChange([...value, text]);
            event.currentTarget.value = '';
          }}
        />
      </div>
    </Field>
  );
}
export {
  VerdictChip,
  ActorBadge,
  RunEndingBadge,
  NotRunBadge,
} from './verdict';
export { RiskMeter } from './risk';
export { SqlPreview, SqlText } from './sql-preview';
export type { GateVerdict } from '../../lib/verdict';
