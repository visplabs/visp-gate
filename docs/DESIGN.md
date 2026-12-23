# Design system

The console's visual language is **Harbor**: calm slate surfaces, one blue for
actions, and strong colour only for risk. Its audience is engineers, DBAs and
security administrators who query production databases, and now the people who
answer for AI agents that do the same.

Three rules decide every colour:

1. **Slate is the ground.** Surfaces, text and lines are one cool grey family.
   Dark is the default theme; light is a full second theme, not a tint.
2. **Blue means "you can act here".** One action blue marks primary buttons,
   the selected item, switches that are on, and the focused control. It never
   marks risk, and nothing else is blue except SQL keywords in the editor.
3. **Strong colour means risk.** Verdicts take the hues (Allowed green, Masked
   violet, Held amber, Blocked red). Environments never do: they are slate,
   told apart by weight and pattern (production ink with hazard stripes,
   staging a slate outline, development quiet), and shaped as a square
   uppercase tag where a verdict is a rounded chip with an icon. Environment
   is where; a verdict is what the gate decided. Words and shapes always carry the
   meaning alongside colour. Health is neutral when healthy; Degraded (amber
   square) and Down (coral hollow dot and word) take risk colour because an
   unavailable database is a risk. A cloud label is plain text with no colour.

Implementation: tokens in `web/src/styles/tokens.css`, shared rules in
`web/src/styles/refinement.css`, primitives in `web/src/components/ui/`
(previewed at `/ui?kitchen-sink` in development builds). The source of the look
is the Harbor design canvas; where the canvas and this document differ, this
document describes what is built.

## Tokens and typography

`web/src/styles/tokens.css` is the single foundation source. Existing `--bg`,
`--text`, `--muted`, `--border` and semantic status names are role aliases, not
independent palettes.

| Role              | Token                | Light     | Dark      |
| ----------------- | -------------------- | --------- | --------- |
| Ground            | `--paper`            | `#F4F6F9` | `#0E1217` |
| Surface           | `--surface`          | `#FFFFFF` | `#141920` |
| Subtle fill       | `--subtle`           | `#E9EDF2` | `#1B222B` |
| Hover             | `--hover-fill`       | ink 8%    | `#242D38` |
| Line              | `--rule`             | `#DDE2E9` | `#26303B` |
| Text              | `--ink`              | `#17202B` | `#E4E9EF` |
| Text 2            | `--label-secondary`  | `#4A5665` | `#AAB4C0` |
| Text 3            | `--label-tertiary`   | `#5F6B79` | `#8794A2` |
| Action            | `--action`           | `#3559C7` | `#8FB0FF` |
| Action, hover     | `--action-hover`     | `#2C4BAB` | `#A6C0FF` |
| Action, soft      | `--action-soft`      | `#E8EDFB` | `#1C2740` |
| On action         | `--on-action`        | `#FFFFFF` | `#0E1217` |
| Success (status)  | `--env-dev-text`     | `#17755F` | `#5FD0B3` |
| Success soft      | `--env-dev-soft`     | `#E2F3EE` | `#12302B` |
| Warning (status)  | `--env-staging-text` | `#8A5A0B` | `#EDB95E` |
| Warning soft      | `--env-staging-soft` | `#FBF0D9` | `#33290F` |
| Danger (status)   | `--env-prod`         | `#C22F3C` | `#FF9AA0` |
| Danger soft       | `--env-prod-soft`    | `#FBE9EB` | `#3A1D22` |
| Dialog danger     | `--env-prod-action`  | `#C22F3C` | `#FF8087` |
| Env: production   | `--env-prod-fill`    | `#1D242D` | `#E4E9EF` |
| Env: staging      | `--env-staging-fill` | `#E3E8EE` | `#26303B` |
| Env: staging text | `--env-staging-ink`  | `#2F3A47` | `#D5DCE4` |
| Env: dev text     | `--env-dev-ink`      | `#4A5665` | `#AAB4C0` |
| Env: staging rail | `--env-rail-staging` | `#6B7785` | `#8794A2` |
| On risk           | `--on-risk`          | `#FFFFFF` | `#0E1217` |
| Selection         | `--selection`        | `#D6DEF5` | `#2B3A5C` |
| Syntax keyword    | `--syntax-keyword`   | `#3559C7` | `#8FB0FF` |
| Syntax string     | `--syntax-string`    | `#8C6A2F` | `#E2C08D` |
| Syntax number     | `--syntax-number`    | `#6B4FB0` | `#C7B0F2` |
| Syntax comment    | `--syntax-comment`   | `#5F6B79` | `#8794A2` |

Amber is too light for text on white, so the light theme darkens the staging
and development text while the bands keep the base hues. In the dark theme the
production Run button is coral with dark text; in the light theme it is red
with white text. The four syntax colours are quiet on purpose: the verdict next
to the Run button is the only place that speaks about risk.

### Type

Two faces, both bundled with the console: **Geist** for the interface and
**Geist Mono** for SQL, hosts and identifiers (`@fontsource-variable/geist` and
`@fontsource-variable/geist-mono`, SIL Open Font License 1.1). The console
never asks another server for a font, or for anything else: a security product
must not call out. The stacks are `'Geist Variable', 'Geist', system-ui,
sans-serif` and `'Geist Mono Variable', 'Geist Mono', ui-monospace, Menlo,
monospace`.

Names that people copy and compare (cluster names in tables, schema names,
login names, token hints) use the mono face with the slashed zero, where `0`
and `O`, and `1`, `l` and `I`, are easy to tell apart.

Sizes are 12 (small labels), 13 (data and body), 14 (base), 17 (section
titles), 22 (page titles) and 28 (metrics). Weights are 400 and 600. No italic
face is bundled. Text hierarchy uses three slate tones (text, text 2, text 3),
not opacity.

The theme is set by `web/public/theme.js` before first paint, so the page
never flashes the other theme. It is a file because the server's content
security policy does not allow inline scripts.

### Layout, controls and motion

- **Space over lines.** At most one bordered container per page. The console
  is one surface; schema, editor, results and safety are separated by hairlines.
  Hairlines use the line colour, 0.5px on 2× displays. Tables have no
  vertical rules, an unboxed 12px header and quaternary-fill row hover.
- **Quiet controls.** Buttons are 28 / 32 / 44px (phone primary); one primary
  per view. Icon buttons are borderless with a hover fill and a tooltip.
  `SegmentedControl` (equal segments as wide as the widest label, sliding
  thumb, arrow-key navigation) replaces view/filter tab rows; `Switch` replaces
  checkboxes for settings; checkboxes remain only for row selection. Inputs
  are filled, borderless until hover/focus. Badges are text on a soft fill.
  Lucide icons at 16px, stroke 1.5. A destructive button (Delete, Revoke,
  Reject, Withdraw) takes the risk colour: red text on its soft fill with a
  quiet red border in a page, and filled red where a dialog asks to confirm
  it; its label keeps its colour on hover. A trigger inside a table row
  only opens such a confirmation and may stay quiet; a destructive menu
  item is red text. An action that is undone in one step (Pause, Resume) is
  not destructive, nor is stopping a query the person is running (the
  console's Cancel): those buttons are neutral. A confirmation names its
  action ("Delete cluster", "Revoke grant", never "Confirm") and says the
  same while it works ("Deleting…"); a destructive one starts with the
  focus on Cancel, so Enter alone does not destroy, and says why its button
  waits when it does. While it waits or works, a destructive button is not
  faded like other disabled buttons: it turns slate (text 2 on the subtle
  fill) with a dashed edge in the risk colour, so its label stays readable.
  A pressed button moves down 1px. The chosen segment or tab is bold, and
  every segment's label and every label in a page's tab strip (its words
  and its count each, the count also for a "+" it may lose) keeps room for
  its bold, so choosing one moves no other (a count that gains or loses a
  digit may still move the tabs). The one exception is the console's query
  tabs, which the person names: they are not bold, and the chosen one
  drops its 1px side edge, so the tabs after it move by 1px.
- **Materials.** Sidebar, top bar, menus, popovers, tooltips, toasts and the
  command palette use a translucent material (`saturate(180%) blur(20px)` over
  80% surface) with an opaque fallback for no support and for
  `prefers-reduced-transparency`. Dialogs and sheets are opaque. Only floating
  layers have shadows (0.5px edge + 2/6px + 12/32px soft).
- **Radii are concentric.** Dialog 14, panel 10, control 7; a nested shape uses
  its parent's radius minus the padding between them.
- **Motion.** 120 / 200 / 320ms; sheets ease `cubic-bezier(0.32, 0.72, 0, 1)`,
  popovers `cubic-bezier(0.2, 0, 0, 1)` and grow from their trigger. Dialogs
  fade and scale from 0.98; segmented thumbs slide. Nothing animates on load or
  loops; reduced motion leaves fades only.
- **Focus.** Controls show an outline plus a 3px ring in the action blue; text
  buttons in tables show a 2px action outline. Table rows and scrolling
  regions show a 2px outline in the text colour. All are visible at ≥ 3:1.
  Dialogs focus themselves on open, not their close button, so the close
  tooltip doesn't appear and the first Escape closes the dialog.
- **Preferences apply and persist immediately** in this browser; there is no
  Save step.
- **Unsaved changes are guarded.** A page with a save bar (safety policy,
  notices, network rules, a cluster's connection) asks before it is left by
  a link, Back, another tab or logging out. A tab opens on a click, Enter or
  Space; arrow keys only move between tabs, so they never leave such a page.
  On the safety policy the bar's main button is not disabled for a value
  that cannot be saved: the bar says "Fix the marked values first", and the
  button moves the focus to the first marked value, which says why at its
  field. Notices and network rules disable their button while a value is
  wrong and say beside it what to fix; a cluster's connection disables Save
  until it has what it needs.

## Environment frame

Everything right of the sidebar and below the top bar, on every cluster tab and
the selected-cluster console, carries one band across its top edge:

- Production: an 8px band of static −45° ink/ground diagonal stripes
  (`--env-rail-prod`; 6px on phones).
- Staging: a 4px solid slate band (`--env-rail-staging`).
- Development: a 2px faint line (`--env-rail-dev`).

Width and pattern encode risk; no environment uses a verdict hue. Nothing animates. Clusters
inventory group headings repeat the treatment as a small swatch. The compact
header has the cluster name, environment word, health/latency, mono host (hidden
on phones; available in Settings and on hover), access and an inline drift link.

Run actions name their target: `Run on production` (production colour), `Run on
staging` (amber family) and `Run` (action blue) in development. Approval-required writes
keep the explicit Request approval action; blocked SQL disables execution. One
Export menu holds CSV/JSON downloads and clipboard formats. Completed results are
their own confirmation (no toast). Their toolbar says which statement made
them (its first line, whole on hover) and when it ran (on a phone without the
_Completed_ badge, to make room); once the editor holds other SQL
the rows are dimmed (text 3, not opacity) and one polite status line says
"Results are from an earlier statement", until the next run. The schema
marks a column the policy masks (eye-off, violet) and a table it blocks (ban,
red) with an icon, a word for screen readers and a sentence on hover. A run without rows shows one panel where the
results go: the same _Failed_, _Cancelled_ or _Outcome unknown_ badge as History
(or the gate's _Blocked_ or _Held_), what happened in plain words, the
database's own message when there is one, and only actions that help: _Edit
query_, _Find in schema_, _Run again_ (only when running again can work),
_Check health_, _Open History_ (when nobody knows whether it ran), _Check
again_ (the gate refused it when it ran) or _Request approval_. _Run again_ is
for the SQL that failed: after an edit the panel says so and offers it no
more, and while the bar cannot run it the button is disabled with the reason
beside it. A long message scrolls in its own box, so the hint and the actions
stay in view on a phone. When the gate refuses a run, the pre-flight bar
checks again by itself. Phone editors keep at least six visible lines
and the results status line switches to short forms so the first rows stay in
view.

## Pages

- **Overview** opens with a greeting and one line of counts. _Needs you_
  holds the approvals waiting for my review and my own pending requests
  ("Nothing needs you." when empty). Then recent queries
  (Mine/Everyone). The setup checklist is compact, dismissible and hidden once
  complete. Where _Needs you_ is: first, above setup, the demo card, Agents
  and the gate's tiles, when a review waits, so its _Review_ is on the
  first screen; otherwise in its usual place, below the tiles. Once its own
  read is in, the page waits up to 300 ms for the reviews; if they have not
  answered by then, it shows with _Needs you_ in its usual place, loading.
  A first read of the reviews that fails also leaves it there.
  After that only a read that works moves it: up when it finds the first
  review, down when the last one has gone; a read that fails keeps its
  place. It moves as it is: the focus stays on its control. Where the page
  is after a move depends on the page just before the change ("in view" is
  the part of the page below the top bar): if the focus was on a control in
  the section and that control is still there, it is kept in view, whole
  (when the focused review itself goes, the focus falls to the page and the
  next rule decides); else, if the section was in view, its top is shown below the top bar (moved up, the page goes
  to its top); else the page does not change the scroll at all. A focus
  elsewhere on the page never scrolls it. Once it has loaded, the page has exactly one primary action,
  chosen in this order: the first review waiting, setup's next step while
  setup shows, "Connect an agent" when there is no agent, else _Open
  console_; every other action is secondary. On a phone the four buttons
  that can be the primary one (_Open console_, a review's _Review_, setup's
  step and the empty Agents card's _Connect an agent_) keep the 44px touch
  height when they are not. A
  workspace where nothing has run and nobody asked for a write offers an
  administrator _Try the demo_: the two commands from the demo guide, each
  with a Copy button, and a link to the guide. It goes with the first query
  or request.
- **Clusters** default to dense rows grouped Production, Staging, Development:
  name/engine monogram, health, cloud and region, truncated host, project,
  your access, last queried. Rows are keyboard navigable. Card view remains
  available. With eight clusters or fewer the six filters (search, project,
  environment, engine, cloud, health) wait behind one _Filters_ button that
  counts the active ones; closing it keeps every filter. With more clusters,
  or when the page opens with a filter in its address, they show in the bar.
  The choice is made once, when the list has loaded, and stays while the
  page is open.
  _Add cluster_ assumes no provider (the wizard asks for one), says in one
  sentence what the TLS default does and when to change it, and asks before
  it saves a cluster whose connection test failed or was not run, naming the
  failure.
- **Cluster tabs** (schema, health, access, settings) use grouped-list layouts.
- **Policy** starts with a plain summary ("Reads return at most 1,000 rows.
  Writes are blocked. DDL is blocked."), then grouped rows of label, one-line
  explanation and control with units (seconds in the UI, milliseconds to the
  API). Rows that differ from the environment default show _Customized_ and
  _Reset to default_; a save bar appears only with unsaved changes.
- **Approvals** is a two-pane inbox on a wide screen with segmented filters
  and counts (Pending, Approved, Done, Mine, All; Done holds the requests
  that ran, failed, or were rejected, withdrawn or expired). When the page
  is narrower than two readable panes (1100 px of page, so the sidebar's
  width counts), the list and the request are two views: opening a request
  is a step that Back and Escape undo (Escape leaves a field first), and its
  title takes the focus. Phones open the request as a full-screen sheet
  with sticky actions. With no request at all and no filter, the views give
  way to one centred card: what waits here, the demo agent's command with
  a Copy button, _Open console_ and the demo guide. Each
  view is one list of the server, and the counts are the server's, of every
  request that matches the search and the cluster. A request an agent asked for
  shows a robot outline instead of initials and says "Asked by agent _name_ for
  _owner_". _What changes_ shows the dry run: the count, how the approval is
  bound in plain words, the notes, and before/after rows (see below). A
  request that ran shows its _Receipt_ (who asked, approved and ran it, rows
  previewed and changed, the binding, the digest with a copy button) with one
  badge for its signature: "Signature valid" (neutral), "Not verified"
  (amber, with a sentence that says to treat it as unproven: a key id proves
  nothing) and "Not valid: this record was changed" (coral). Withdrawn and
  expired requests have neutral badges: they are not a risk, they just will
  not run.
- **History and Audit** group rows under day headings. A History row shows the
  verb, tables and a syntax-tinted SQL preview. An Audit row shows the action
  and one line made from the details the gateway records (a query event says
  that the query was started or refused and that its SQL is in History; it
  holds no SQL). A denied query shows _Blocked_ once; a query that failed
  shows _Failed_ first, never a green _Allowed_: in its row, in the expanded
  row before its SQL and, on a phone, above its SQL. How a run ended is a
  square status badge with an icon, not a verdict chip: _Failed_ coral,
  _Outcome unknown_ amber, _Cancelled_ slate. The date-range popover
  offers Today, Last 7 days, Last 30 days and Custom. Day headings, the
  presets and the filter use the time zone the rows are shown in (the
  Preferences choice), and the page says which. At 900px and narrower each
  History and Audit row is a card: its main fact (the query, or the action)
  first, then each value under the name of its column; nothing scrolls
  sideways, and a screen reader still reads a table with its headers. A
  value said above the SQL (a status, who ran it) keeps its cell, out of
  sight, so every cell stays under its own header. A long cluster name
  wraps inside its part of the card, and a linked query tints its whole
  card.
- **Audit integrity.** Above the filters, one quiet line states the hash
  chain: "Chain intact up to _time_ · _N_ rows sealed · _M_ waiting". It is
  read again every fifteen seconds and never from a cache. Rows that another
  master key sealed get an amber _Partly verified_ badge and a sentence; the
  line then never says "intact". A break is the only risk state: one alert
  with a coral _Chain broken_ badge, what happened, what it means, the
  position and the event, and what to do. A long wait for sealing is a
  sentence, not an alert. Each row has a _Sealed_ column with a word and a
  shape (lock: Sealed; clock: Waiting). _Verify now_ shows its answer next to
  the button and keeps it there; a refusal for too many checks says how long
  to wait.
- **Users and Access** use list rows with quiet badges; destructive actions live
  in a row menu with confirmation; _Added by_ shows a person or "—".
- **Settings (Profile among its tabs), Login, command palette, dialogs, toasts,
  empty states, skeletons and errors** all use the shared primitives.
  Settings has one h1, "Settings", above its tabs; each tab starts at h2 and
  its sections at h3. The command palette also lists the documents, last;
  the user menu's _Documentation_ opens the list of them (`/help`). A
  document shows the pictures the docs hold, framed and no wider than its
  column.
- **Sign-in says why it shows**, from a fixed set only: "Your session ended.
  Sign in again." when this browser had a session and the gateway answered
  401, "You signed out." after Log out, nothing on a first visit. The reason
  travels in the app's history state, never in the address, and is said once
  (a status line; a reload does not repeat it).
- **An empty list says why.** Nothing there yet and nothing matching are two
  states: the second names what hides the rows and offers "Clear filters"
  ("Clear search" when a search is all there is). Clearing is one step that
  Back undoes, and the focus moves to the first filter. "Load more" is said
  and shown only when there is more to load.
- **A date range is applied whole or not at all.** A date half typed, a
  start after the end, or a range written into the address that is not
  one, leaves the list as it was. The field (for the address: the _Date
  range_ button) is marked and says why, and _Done_ waits. A field still
  being typed is told quietly; it is marked as wrong once it is left.

## Dates and times

Every date and time on the page is written by one module,
`web/src/lib/time.ts`, and shown by the components in
`web/src/components/ui/time.tsx`; nothing else formats a time. The
console's words are English, so its times are too: one English locale
(`en-US`), whatever the browser's language, in the browser's time zone, or
in UTC when the person chooses it in Preferences. Hours are 24-hour. The
zone is named in every full time ("GMT+5:30", "EST", "UTC"), and day
headings, date presets and date filters use the same zone as the rows.

Each kind of time has one form, the same on every page:

| Kind                               | Form                                                                                                                                                                          | Where                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| When something happened, in a list | "Just now", "5 min ago", "3 hr ago", "2 days ago"; further than 30 days, the date ("Oct 22", "Oct 22, 2025")                                                                  | History, the audit log, Approvals, Agents, a last check                                     |
| A moment ahead                     | "In 2 min", "In 2 hr 5 min", "In 3 days"; never "Just now"                                                                                                                    | a time more than a minute ahead of the clock (less is the two clocks differing, and is now) |
| A countdown                        | "Expires in 45 min", "Expires in 2 hr 5 min", "Expires in 30 days", "Expired"; further than 30 days, "Expires Jan 9, 2028"                                                    | a request waiting for review                                                                |
| A moment named in full             | "Dec 5, 03:08 GMT+5:30"                                                                                                                                                       | a receipt, a session's start, a delivery error, the chain's last check                      |
| One that can be far away           | always with its year: "Dec 5, 2026, 03:08 GMT+5:30"                                                                                                                           | an expiry, a last sign-in, a creation                                                       |
| A time of day under a day heading  | "03:08:15"                                                                                                                                                                    | the steps of an agent's session                                                             |
| A day heading                      | "Today", "Yesterday", "Dec 3"; another year "Dec 3, 2025"                                                                                                                     | History, the audit log                                                                      |
| A database value                   | "2026-12-05 03:08:00 GMT+5:30": every part, so two values never read the same; a time without a zone keeps its own clock; a date, or a value that is not a real time, as sent | the console's results, an approval's preview                                                |

- **The year** is said whenever it is not this year (where the person is),
  and always for an expiry, a last sign-in or a creation.
- **Units** are "min", "hr" and "day"/"days", in every relative time and
  countdown; a count of hours is never written as "720h 0m".
- **Rounding**: under a day a countdown rounds up to the next minute
  ("Expires in 2 min" from 61 s), so it never says less time is left than
  there is. From 24 hours on, every relative time and countdown says whole
  days, rounded down ("1 day" for 47 hr 59 min). A moment ahead rounds down
  to the minute ("In 1 min" from 61 s to 119 s) and keeps its minutes
  ("In 1 hr 59 min"); a moment in the past rounds down to its largest unit
  ("1 hr ago" for 1 hr 59 min). Within a minute either way is "Just now".
- **A relative time keeps its exact time at hand** ("Dec 5, 2026, 03:08:15
  GMT+5:30"). It is in the time's text for a screen reader, after the
  words. On the page the time is a tab stop and shows the exact time in a
  tooltip on focus, as on hover; the tooltip stays while the page or the
  table scrolls to show the time, and Escape hides it. Inside a link or a
  button, which cannot hold another control, it is part of the control's
  words and on hover; the page that opens says it again. A database value keeps the value as
  sent the same way.
- **Day headings follow the clock**: a list left open past midnight moves
  its rows from Today to Yesterday within a minute.
- **A time that is missing or not a time** never reads "Invalid Date", a
  count of days since 1970 or a crash. It reads "Unknown", or what the
  field means when there is none ("Never" for a last sign-in or an
  expiry); a zero time (1970-01-01) is not a time. A row whose time is not
  one stays in its list, under an "Unknown date" heading, and matches no
  date filter.
- **A latency** is whole milliseconds ("186 ms"); a check measured under a
  millisecond reads "<1 ms", and one that was not measured shows none.

## Contrast measurements

Computed from the token values with the WCAG 2 formula (lowest first per
theme). Every pair meets AA for normal text (4.5:1). The browser tests also
scan the rendered screens with axe in both themes.

| Theme | Pair                    | Text      | Background | Ratio   | AA   |
| ----- | ----------------------- | --------- | ---------- | ------- | ---- |
| Dark  | tertiary on surface     | `#8794A2` | `#141920`  | 5.71:1  | Pass |
| Dark  | syntax comment          | `#8794A2` | `#141920`  | 5.71:1  | Pass |
| Dark  | danger button, hover    | `#FAAAB0` | `#522C31`  | 6.49:1  | Pass |
| Dark  | development on its soft | `#5FD0B3` | `#12302B`  | 7.52:1  | Pass |
| Dark  | production on its soft  | `#FF9AA0` | `#3A1D22`  | 7.53:1  | Pass |
| Dark  | secondary on raised     | `#AAB4C0` | `#1B222B`  | 7.63:1  | Pass |
| Dark  | danger button, waiting  | `#AAB4C0` | `#1B222B`  | 7.63:1  | Pass |
| Dark  | text on dialog danger   | `#0E1217` | `#FF8087`  | 7.78:1  | Pass |
| Dark  | staging on its soft     | `#EDB95E` | `#33290F`  | 7.99:1  | Pass |
| Dark  | action on surface       | `#8FB0FF` | `#141920`  | 8.26:1  | Pass |
| Dark  | syntax keyword          | `#8FB0FF` | `#141920`  | 8.26:1  | Pass |
| Dark  | secondary on surface    | `#AAB4C0` | `#141920`  | 8.40:1  | Pass |
| Dark  | dialog danger, hover    | `#0E1217` | `#FB8F96`  | 8.47:1  | Pass |
| Dark  | production on surface   | `#FF9AA0` | `#141920`  | 8.73:1  | Pass |
| Dark  | action on ground        | `#8FB0FF` | `#0E1217`  | 8.79:1  | Pass |
| Dark  | text on action button   | `#0E1217` | `#8FB0FF`  | 8.79:1  | Pass |
| Dark  | secondary on ground     | `#AAB4C0` | `#0E1217`  | 8.95:1  | Pass |
| Dark  | syntax number           | `#C7B0F2` | `#141920`  | 9.18:1  | Pass |
| Dark  | syntax string           | `#E2C08D` | `#141920`  | 10.22:1 | Pass |
| Dark  | text on selected row    | `#E4E9EF` | `#1C2740`  | 12.17:1 | Pass |
| Dark  | text on raised          | `#E4E9EF` | `#1B222B`  | 13.13:1 | Pass |
| Dark  | text on surface         | `#E4E9EF` | `#141920`  | 14.46:1 | Pass |
| Dark  | text on ground          | `#E4E9EF` | `#0E1217`  | 15.39:1 | Pass |
| Light | production on its soft  | `#C22F3C` | `#FBE9EB`  | 4.77:1  | Pass |
| Light | development on its soft | `#17755F` | `#E2F3EE`  | 4.88:1  | Pass |
| Light | syntax string           | `#8C6A2F` | `#FFFFFF`  | 4.98:1  | Pass |
| Light | danger button, hover    | `#A02C39` | `#F4D3D6`  | 5.19:1  | Pass |
| Light | staging on its soft     | `#8A5A0B` | `#FBF0D9`  | 5.23:1  | Pass |
| Light | tertiary on surface     | `#5F6B79` | `#FFFFFF`  | 5.43:1  | Pass |
| Light | syntax comment          | `#5F6B79` | `#FFFFFF`  | 5.43:1  | Pass |
| Light | production on surface   | `#C22F3C` | `#FFFFFF`  | 5.58:1  | Pass |
| Light | text on dialog danger   | `#FFFFFF` | `#C22F3C`  | 5.58:1  | Pass |
| Light | action on ground        | `#3559C7` | `#F4F6F9`  | 5.70:1  | Pass |
| Light | action on surface       | `#3559C7` | `#FFFFFF`  | 6.17:1  | Pass |
| Light | text on action button   | `#FFFFFF` | `#3559C7`  | 6.17:1  | Pass |
| Light | syntax keyword          | `#3559C7` | `#FFFFFF`  | 6.17:1  | Pass |
| Light | syntax number           | `#6B4FB0` | `#FFFFFF`  | 6.23:1  | Pass |
| Light | danger button, waiting  | `#4A5665` | `#E9EDF2`  | 6.35:1  | Pass |
| Light | dialog danger, hover    | `#FFFFFF` | `#AA2D3A`  | 6.68:1  | Pass |
| Light | secondary on ground     | `#4A5665` | `#F4F6F9`  | 6.90:1  | Pass |
| Light | secondary on surface    | `#4A5665` | `#FFFFFF`  | 7.47:1  | Pass |
| Light | text on selected row    | `#17202B` | `#E8EDFB`  | 14.04:1 | Pass |
| Light | text on ground          | `#17202B` | `#F4F6F9`  | 15.18:1 | Pass |
| Light | text on surface         | `#17202B` | `#FFFFFF`  | 16.43:1 | Pass |

## Agents and the database setup check

Two screens belong to the agent gate.

**Agents** (`/agents`) lists the programs that query for a person. Each row
has the agent, its one owner, what it can reach, its level and its state. The
detail has what it can reach (each database with its environment word and
cloud label), the guardrails, its tokens and the tools it gets.

The guardrail texts say only what is true for every database. They do not
claim that protected values never leave the gateway, or that other tables are
hidden from the agent: on a database without an agent login the gateway's own
checks are the only protection, and the texts say which layer does what. A
token is shown one time, in the dialog that creates it, and afterwards only as
`vda_agent_••••` with its last four characters.

**Agent login** (a tab on a PostgreSQL cluster, for its administrators) is the
database setup check. One badge states the result in the words of the person
who must act: In sync (mint), Check needed (amber), Too open, Could not check
and Password needed (coral), Not checked (neutral). A result from before a
policy or cluster change is never shown as the present state: the badge says
Check needed until a new check has run. Findings are grouped as "Must be repaired" and "Worth a look", each
with the object and one sentence. The setup script is shown as text to copy or
download; the console never runs it.

Neither screen uses risk colour for anything but a real risk state (Too open,
Could not check, Password needed, a paused agent).

## Changed values

Preview tables (before and after a write) follow the result tables: no
vertical rules, and a column says in its header what is special about it:
`· written` when the statement writes it, `· masked` when it is protected,
`· hidden` for a new value that may not be shown for another reason (computed
from something protected, or an `INSERT` without a column list). A written
column is marked even when its values are hidden, so two tables that look the
same still say what changes.

A changed value in the after table is **bold and underlined** on a subtle
fill, and screen readers hear "Changed:" before it, so the change never
depends on colour. Cells are marked only when the rows can be paired for
certain: by a column in both samples that is shown, not written, and unique,
with no row cut from either sample. Otherwise no cell is marked and one line
says "Rows cannot be matched one to one here; written columns are marked." A
guessed mark would be worse than none.

The key column and the written columns come first, so a phone shows the change
without scrolling; long values are cut in the middle on a phone
(`0000…00002041`) and stay whole on hover and for screen readers. "showing 20
of 47" says when the server cut the sample. The binding sentence follows the
request: "It will run only on these exact rows" while it can run, "It was
bound to these exact rows" after.

Dialogs give focus back to the control that opened them; one opened from a
menu gives it to the button that opened the menu, because the menu item is
gone. When the action removed or disabled that control, focus goes to a
stable place in the same area (`data-focus-return` on the area,
`data-focus-target` with `tabIndex={-1}` on the element): the count above
the grants, the heading of a section, the menu of the query tab that is
left. When the page has no such area, or the action left the page (a
deleted cluster), it goes to the page's heading. It never falls to the
document itself.

A new page takes the focus at its heading, so a screen reader starts at
the top of what was opened, not on the link that is gone. A new page is a
new path, or on Agents and the console the agent, the connect wizard or
the cluster that the address names; a tab, a filter or a linked row is
not. The first page of a visit leaves the focus where the browser puts it.
A page that puts the focus in itself (a linked History row, a not-found
heading) keeps it, and so does a dialog or a menu that is still open. A
heading that stands in while the page loads (`data-loading-page`) does not
take it from the link: the page's own heading does when it comes. A
dialog that leads to another page (a palette choice, a deleted cluster)
leaves the focus to that page's heading. One function applies this rule
and the last resort above (`focusPage` in `web/src/components/ui`).

## The pre-flight bar

The console's verdict lives in one bar under the SQL editor, next to the
button it explains. It is always on screen, also when the safety panel is
closed and on a phone.

- **Three states**, in words and with a mark, never by colour alone: _Safe to
  run_, _Needs approval_, _Blocked_. The colour of the mark and of the bar's
  left edge only repeats the state.
- **One sentence of why**, and when the guard changes the SQL, exactly what
  it adds (`LIMIT 1001`), marked as code.
- **One next step.** Run; open the approval request; apply the guard's fix;
  or, when only an administrator can help, no button and a sentence that says
  who. The server decides the state and the step (`preflight` in the analyze
  answer); the console never works it out from the verdict when the server
  sent one.
- **A table not in the schema as loaded** is a warning line under the
  sentence (a triangle and the names, as code): it changes neither the state
  nor the button. It is not shown without a loaded schema, for a schema the
  console did not load, a system catalog, or a script that changes the
  schema. The gateway lists a statement's tables, not its columns, so
  columns are not checked.
- **While the check runs** the last answer stays, dimmed, with "Updating…",
  and the button waits. When the check fails the bar says so and its one
  action is "Check again". Nothing runs on a stale or failed check.
- **For assistive technology** the bar is a group with one polite status
  line. The line is set 700 ms after an answer has settled and only when its
  text differs from what was said last, so typing does not make it speak.
  The line names the state in other words ("Check passed.", "Approval
  needed.", "Not allowed.") so that the label on screen stays the one element
  with its text.
- **On a phone** the sentence goes under the state and the button. With a
  safe statement that the guard changes, the line shows what the guard adds;
  the general sentence and the reason stay for the status line.

The safety panel holds the details (risk, issues, suggestions, the SQL that
runs) and no longer repeats the verdict in the console. On the approval
screen, which has no bar, it still shows it.

The agent session view follows the same rule for its marks: _Done_, _Needs a
person_, _Refused_ and _Failed_ are words with an icon; the coloured edge of
a step repeats them.

## Known gaps

These need API support before the console can show them exactly:

1. Access shows "—" for _Added by_: `Grant.created_by` is only a UUID. A
   nullable grantor object `{id, name, email}` would let it show a person.
2. _Last queried_ on the clusters list is derived from the caller's 200 most
   recent history records; "—" means "not in that window". A per-cluster
   last-query timestamp would make it exact.
3. Connected clusters report `postgres` or `mysql` only, so MariaDB clusters
   can't show their own engine marker once imported.
4. The server reads the History/Audit date range as UTC days. The console asks
   for a day more on each side and trims the rows to the person's time zone,
   so its counts there are of loaded rows (the UI says so). A `from`/`to` with
   a time would fix that.

Discovery and inventory tables scroll horizontally on phones to keep their
columns rather than collapsing into cards (History and Audit are cards).

## Verification

`npm run test:e2e` scans every route, including Agents and the Agent login tab,
with axe at 1440 × 900 and 390 × 844 in both themes, and checks that the console loads its fonts from its own bundle and
calls no other host. Recompute the contrast table when a token changes, and keep
both clean when changing tokens or primitives.
