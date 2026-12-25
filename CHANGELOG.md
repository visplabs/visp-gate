# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Before 1.0, minor releases may
change the API and storage schema; migrations run automatically at startup.

## [Unreleased]

### Changed

- The Helm chart limits how much of a node's disk one pod may use:
  `ephemeral-storage` is 128Mi requested and 1Gi at most. It counts the pod's
  `/tmp`, capped at 16Mi as before, and its container logs. Kubernetes evicts
  a pod that goes over the limit. If your nodes keep more than about 900 MiB
  of logs for each container, raise
  `resources.limits.ephemeral-storage`.

### Fixed

- Console: voice control finds a button or a link by the words on it. The
  search button, the user menu, an agent's name, a row in Approvals, a date
  range and some others had a name for assistive technology that left those
  words out. A screen reader now hears every word of an Approvals row.
- Console: a click on the title of a list of values, such as "Masked
  columns" in a cluster's policy, no longer removes its first value.

## [0.4.1] - 2026-12-25

Only the Linux download changes; the gateway and the console work as in 0.4.0.
Coming from 0.3.0 or before, first read "Upgrade" in the
[notes of 0.4.0](https://github.com/visplabs/visp-gate/releases/tag/v0.4.0):
its migrations cannot be undone.

### Fixed

- The Linux x86_64 download starts on systems with glibc 2.28 or newer, such
  as Debian 10, Ubuntu 20.04 and Red Hat Enterprise Linux 8. Until now it
  needed glibc 2.39 and stopped at start on anything older, Ubuntu 22.04 and
  Debian 12 included. The Docker image was not affected.

## [0.4.0] - 2026-12-24

### Upgrade

- Migrations 0015 to 0017 run at startup, and there is no way back: once
  they are applied, a node of 0.3.0 or before that restarts refuses to
  start. Take a backup of the metadata database first, finish the rolling
  upgrade rather than restart old nodes, and do not upgrade while a backup
  or another long transaction uses `query_history` or writes to `users`. See
  "Upgrading to history kinds" in [DEPLOYMENT.md](docs/DEPLOYMENT.md).
- The History CSV has new columns and another order, and its `status` is in
  words (`Completed`, not `ok`). A script that reads it should find columns
  by name. `execution_kind`, `approval_id` and the other columns of 0.3.0
  keep their names.

### Added

- `GET /approvals` takes several statuses separated by commas
  (`status=approved,executing`), and its `counts` also has `executing` and
  `done` (ran, failed, rejected, withdrawn or expired). One status works as
  before.

- A failed statement's 502 `upstream` answer says why in a stable word,
  `details.reason`: `database`, `lock_timeout` (it waited for a lock until
  the policy's lock timeout; MySQL's `NOWAIT` stays `database`), `hidden`
  (the database's message is hidden because of masked data), `timeout`,
  `cancelled`, `affected_row_limit`, `unavailable` or `cost_unknown`. A
  client no longer has to match the message text. The code, the status and
  the message are unchanged; `details` was null before. The reason is on
  the live answer only, not in history or on an approval.
- When the database refuses the gateway's login at once, as for a wrong
  stored password, the answer is `unavailable` with the database's message,
  also for a query on masked data. It used to be treated as an error of the
  statement: on masked data its message was hidden behind advice to check
  type conversions, and an agent was told to change its SQL; an agent is
  now told to try again later.
- The console's Format keeps what fits on one line: a statement of up to
  80 characters stays on one line (`select id, name from users where id = 1`),
  and a longer one puts each clause that fits on its own line instead of
  one line per column. Format only changes line breaks and indentation: it
  reshapes the whitespace already between two pieces of the SQL (into one
  space, or a line break and indentation), and never adds or removes a
  space or changes any other character. So `x=-1`, `a=1`, `count (a)` and
  `count(a)` stay as typed, and keywords keep the case they were typed in.
  Strings, quoted names, comments and dollar-quoted bodies stay exactly as
  typed. Before the editor's text is replaced, Format checks that nothing
  else changed. When that check fails, or the SQL cannot be read (an
  unclosed quote or comment), or it holds a control character, Format
  leaves the SQL as it is and says why. Formatting twice gives the same
  text. Format works on PostgreSQL clusters only. On a MySQL cluster it is
  not available yet: the button is shown greyed out and says why, and
  it never changes the SQL there (MySQL names a column it is not given a
  name for by the exact text of its expression, spaces and line breaks
  included).
- The console's results say in their toolbar which statement made them
  (its first line, whole on hover) and when it ran; on a phone the
  _Completed_ badge makes room for it. Once the editor holds other SQL, the rows
  are dimmed and a line says "Results are from an earlier statement";
  running again clears it.
- The console's schema marks a column the policy masks and a table it
  blocks, with an icon, a word for screen readers and a sentence on hover.
  The pre-flight bar warns when a statement names a table that is not in
  the schema as loaded; the warning does not stop Run, and it says nothing
  when the schema has not loaded or the name is a CTE, a function, a
  system catalog or in a schema the console did not load. Columns are not
  checked: the gateway's analysis lists a statement's tables, not its
  columns.
- When the database's message is hidden because it could contain values
  from masked columns, the console says so and links to the cluster's
  policy. The gateway's answer does not say which rule or column hid it,
  so the console does not name one.
- A workspace where nothing has run yet and nobody has asked for a write
  offers its administrators _Try the demo_ on the overview: the commands
  that start the demo and run its agent, each with a Copy button, and a
  link to the demo guide. It goes once there is activity.
- Approvals with no request at all shows one centred card instead of an
  empty list beside an empty detail: what waits there, and the demo agent's
  command to copy. A search or a cluster filter keeps the "no match" state.
- The sign-in page says why it shows: "Your session ended. Sign in again."
  after a session ended, "You signed out." after logging out, and nothing on
  a first visit. It is said once, and nothing in the address can make it say
  anything.
- When the cluster list opens with eight clusters or fewer, its six
  filters wait behind one _Filters_ button that counts the active ones;
  closing it keeps every filter. When it opens with more clusters, or with
  a filter in its address, the filters show as before. The choice is made
  once, when the list has loaded, and does not change while the page stays
  open.
- At 900px and narrower History and the audit log show each row as a card:
  the query or the action first, then each value under the name of its
  column. Nothing scrolls sideways, and a screen reader still reads a table
  with its headers. Wider screens are unchanged.
- The docs in the console show their pictures (the demo guide's overview and
  Connect an agent screens), no wider than the text. The user menu has
  _Documentation_, a list of every document (`/help`), and the command
  palette finds a document by its title.
- When a review waits, the overview shows _Needs you_ first, above setup,
  the agents and the gate's tiles, so its _Review_ button is no longer
  pushed below the first screen by setup (with a short request reason it
  is on the first screen at every size; a very long reason is shown in
  full and can still push it down). When nothing waits, the order is as
  before. The overview waits for the reviews at most a moment; if they
  answer later, the section moves up once. A read that fails never moves
  it. When it moves with the focus on one of its controls and that control
  is still there, the focus stays there and that control is kept in view
  (when the focused review itself goes, the focus falls to the page);
  else, if the section was in view, its top is shown (moved up, the page goes to its top); else the
  overview does not change the scroll.
- An administrator can delete a user who never signed in (an invitation
  made by mistake): _Delete user_ in the row's menu, with a confirmation
  that names the person. `DELETE /users/:id?permanent=true` removes the
  account and its grants and records `user.delete` with the email; it
  answers 409 when the person has signed in or anything records them
  (queries, requests, reviews, audit events, agents), and such an account
  can still only be disabled, as before. Nobody can delete their own
  account, so the last administrator stays. `DELETE /users/:id` now
  refuses any query other than one `permanent=true` or `permanent=false`
  with 400 (`?x=1` used to be ignored), so a mistyped flag such as
  `?Permanent=true` never disables the account instead.
- The audit events `user.create`, `user.update` and `user.disable` record
  the person's `email` in `details`, so the audit log still names a person
  after the account is deleted. Older events, which recorded none, are
  named by the email of another loaded event about the same person, such
  as its `user.delete`.
- History has a _Kind of run_ filter: all kinds, queries, dry runs or
  approved writes. Like the other filters it is in the address
  (`?kind=dry_run`), the server does the filtering (`GET /history?kind=`),
  so _Load more_ and the CSV export hold only that kind, and _Clear
  filters_ takes it away. A kind in the address that the server does not
  know is not sent: the list shows all kinds.

### Fixed

- The organization can no longer lose its last active administrator. Two
  administrators who disabled or demoted each other at the same moment
  both succeeded, and nobody was left to manage users. Now such requests
  run one after the other, and the second gets 409 conflict ("The last
  administrator cannot be removed.") and changes nothing. An invited
  administrator does not count until their first sign-in, so the two cannot
  leave only a person who never signed in; an administrator can still
  disable, demote or delete an invited one. One request on its own behaves
  as before.
- Settings has one main heading, "Settings", above its tabs; each tab's
  title is the next level down. Before, each tab had a main heading of its
  own, so the page's outline changed with the tab. The browser tab's title
  is unchanged.
- The overview has one primary action once it has loaded: the first review
  waiting, else setup's next step while setup shows, else connecting a first
  agent, else _Open console_. While it loads, or when a read it needs
  fails, it may have none. It had up to eight blue buttons. On a phone the
  four buttons that can be the primary one (_Open console_, a review's
  _Review_, setup's step and the empty Agents card's _Connect an agent_)
  keep the 44px touch height when they are not.
- Add cluster no longer assumes AWS: the provider starts empty and the
  wizard asks for one. The TLS mode says what its default does and when to
  change it, and saving a cluster whose connection test failed, or was not
  run, asks first and names the failure; a cluster saved after a passed test
  saves as before.

- On PostgreSQL a statement whose execution was dropped before it ended (for
  example a check that runs inside a request whose client went away, or a
  run that an outer time limit ended) went on running on the database until
  it finished or timed out, with its locks: the gateway only closed the
  connection, and PostgreSQL does not notice that while a statement runs.
  MySQL already stopped such a statement. The gateway now cancels it on the
  server (`pg_cancel_backend`) on every path that runs one: a read, a write,
  a dry run, an approved write, the cost check and the function check. In
  the tests it stops within about 50 ms. On both engines a statement that
  was cancelled and then dropped while the cancel was still being sent
  also stops now; it used to run on.
- A schema change on a MySQL cluster (`CREATE TABLE`, also `… AS SELECT`
  and `… LIKE`, `CREATE VIEW`, `TRUNCATE`, `ALTER TABLE`, `DROP TABLE` and
  the others) was accepted as an approval request with `allow_ddl` on, and
  "Approve and run" then failed with 502 "Cannot execute statement in a
  READ ONLY transaction". MySQL commits most schema changes by itself,
  outside the transaction in which the gateway counts, limits and rolls back
  a change, so the gateway cannot run one safely. The guard now refuses
  every schema change it parses on MySQL when it is checked, run or
  requested, whatever `allow_ddl` and the person's access say, with the
  reason (issue `mysql_schema_change`) and without sending anyone to change
  a policy or an access that would not help; the console says to make the
  change outside the gateway, and an agent is told to stop. Schema
  statements the parser does not know (`CREATE TRIGGER`, `CREATE
  PROCEDURE`, `ALTER DATABASE` and others) were and are refused as
  `parse_error`. A request stored before is refused when it is run.
  `CREATE TEMPORARY TABLE` on MySQL used to run (the table ended with the
  gateway's connection); it is now refused like the others. PostgreSQL is
  unchanged.
- In History, the two buttons in an expanded row ("Link to query" and "Open
  in console") line up with a gap between them, and the expanded SQL uses the
  full width of its cell. A long error message in an expanded row wraps
  inside its cell instead of running across the other columns.
- A database error is no longer replaced by "details hidden because the query
  touches masked data" whenever a masked pattern has no table (such as
  `email`). The gateway now prepares every statement before it runs it. A
  name or syntax error the database raises while preparing (an unknown
  column or table, a type mismatch, a typo) is shown as the database says
  it, to people and agents: preparing reads no table row by itself. Any error
  raised while the statement runs on a possibly masked table is still
  hidden, because it can quote a stored value (a failed cast, a duplicate
  key, a value cast to `regclass`). The new sentence says why it is hidden
  and what the error is most likely about, and the agent's fix says the
  same, except for a refused privilege, which still gets its own fix. The
  error code stays `upstream`.
- The gateway no longer writes a target database's error message to its log,
  where it could quote a stored value: it logs the error's code and kind.
  PostgreSQL notices, which a function can use to print a value, are not
  logged either, whatever `RUST_LOG` says, and the driver no longer logs the
  SQL text of target statements.
- The date filters of History and the audit log keep covering the whole
  record, not only the loaded rows, and now for the exact days of the
  person's time zone.
- The overview's counts include an approved write that you ran for someone
  else, as History does.
- History counts the rows a write changed, as the database reports them: an
  approved `UPDATE` of three rows was recorded with `row_count` 0.
- History tells runs apart. Each entry has `kind`: `query`, `dry_run` (a
  write run and rolled back for a preview) or `approved_write`, and
  `GET /history` filters on it (`kind=query,approved_write` leaves out dry
  runs). An approved write also has `approval_id`, `executed_by` and
  `executed_by_email`: it stays under the requester, and names the person who
  ran it, who now sees it in their own history while they administer the
  cluster or its project. An approved write of an agent's request names the
  agent, and does not count in its hourly budget. Entries from before are all
  `query`. Upgrading: migrations 0015 to 0017 add the columns without
  rewriting `query_history`. Reads and writes of history wait for the
  instant that 0015 locks the table, unless a long transaction holds it
  (then the migration gives up after about 2 s per lock and the node
  restarts), and writes wait while an index is built (0.1 to 0.6 s measured
  on a laptop with 1,000,000 rows; more on a busy server).
  Do not upgrade during a backup. See [DEPLOYMENT.md](docs/DEPLOYMENT.md).
- An approved write that may no longer run because `max_affected_rows` was
  lowered below the approved count now fails with its own code,
  `409 approved_above_limit`, and says that it was not run. It said that the
  data had changed. The request is used up: once the limit is raised, the
  write needs a new request and approval. An agent reads the same code, with
  the advice to ask its owner and to propose the write again only if the
  limit was raised.
- Approvals has a Done view, with its count, for requests that ran, failed,
  or were rejected, withdrawn or expired; before, they were found only under
  All. A write that is running is listed under Approved. A link to a request
  opens the view that holds it. Each view is one list of the server, and
  every count is the server's, of all requests that match the search and the
  cluster, also beyond the first 50; the list then says how many are loaded
  and offers Load more. A
  finished request shows its own outcome (Ran, Rejected, Withdrawn,
  Expired), in its header too and in an agent's session, not the guard's
  Allowed green or Blocked red. A search that matches nothing in the view
  says how many requests match in other views and opens them. The search
  (`q` in `GET /approvals` too) also reads the requester's email and the
  cluster's name. The note Reject asks for reads as an error and goes when
  you move on.
- A link to one query in History opens its row, brings all of it into view
  (or its top, just under the top bar, when it is taller than the screen)
  and focuses it, also when Load more brings it later; it could open below
  the screen. "Link to query" used on the page keeps the screen and the
  focus where they are. The linked row has a quiet tint, and when it is not
  on screen a note says what may be why, and offers to clear what hides it
  while keeping the link: hidden by the dates or the filters, older than the
  loaded rows, or not in the list.
- History shows which agent ran a query, as in Approvals ("Agent
  support-assistant for its owner"), also on a phone on a line after the
  SQL, and the agent's task under the SQL, cut to the width of its cell. The
  expanded row says who ran it and gives the whole task. The Who column no
  longer comes and goes with the rows loaded. The CSV export adds the
  verdict, a readable status, the error, the task, and the agent as
  `agent_id` and `agent_name` (empty when the name is not known).
- Revoking an agent's token asks first, like revoking a grant or deleting an
  agent, and the question names the agent whose client loses access. A
  paused agent's tokens read Paused, not a green Active, with the reason on
  screen, and the agents list counts them as paused. A revoke that fails
  keeps the token, and focus stays on its Revoke button while it runs.
- The audit log's action filter also matches the start of an action name
  ("approval", "agent.tok"), in any case, in the loaded events, and says so;
  while it does, more events load only when asked. Choosing a name from its
  list (the known names and any seen in the log, grouped by area) filters
  the whole log by that name on the server, and the page says that too:
  "all events" and "the whole log" only when nothing is left to load and
  the list does not start at a linked page, and with the actor when one is
  chosen. A key pressed while the filter was applied is no longer lost,
  nor a space typed last, and Tab from the open list goes to the next
  control.
  "JSON details" stays on one line.
- Wording: "1 grant", "1 second", "1 row", "1 unsaved change" and "This
  change takes effect" in the singular; "Your database answers the gate";
  the policy review names each setting with its unit instead of "max rows
  50 49"; an agent's request says "Your agent …
  asked for this", and "or withdraw it" is said only to the person who can;
  the connect wizard, the new-token dialog and Add cluster describe their
  own buttons and fields. Avatar initials are capitals, from the first and
  last word. A taken email is said at the email field, which takes the
  focus and is marked; an error in the form clears when you edit it.
- The safety policy, the notice settings, the workspace network rules and a
  cluster's connection settings ask before you leave them with unsaved
  changes, for a link, Back, another tab of the cluster or logging out, and
  the browser asks before the tab is closed; the changes were lost
  silently. Staying puts you back where you were without asking again, and
  a click right after saving is not held. A tab opens on a click, Enter or
  Space (arrow keys only move between tabs), and one click is one step
  back. A policy value that cannot be saved (such as 0 rows, a time with
  more than three decimals, a pattern longer than the server takes, or an
  address range that is none) says why at its field, and "Review changes"
  moves the focus to the first such value instead of waiting disabled; the
  summary above keeps the saved values meanwhile, and
  nothing shows through below the policy's save bar.
- The project chosen for the cluster list is kept, for each person in this
  browser and across tabs: the sidebar's Clusters link, a cluster's back
  arrow and the command palette open the list on it again. Only a choice
  (the project switcher, the list's project filter, Clear filters) changes
  it; a link that names a project shows it without keeping it, and a
  project that is gone is no choice. On pages that show every project, the
  switcher reads "Projects" and offers to open a project's clusters, with
  nothing ticked; on a cluster page it says which project the cluster is
  in. A long project name ends in an ellipsis, and the menu fits a phone.
- Segmented controls and tab rows centre each label in its segment; labels
  sat at the left with empty space to their right. The chosen resource
  status in discovery is marked by its fill alone, like every other tab
  strip, without an extra underline.
- Destructive buttons (Delete, Revoke, Reject, Withdraw) use the risk
  colour, with AA contrast in both themes, also on hover and in a dialog,
  and a quiet border besides the hue; a later rule had made them look like
  secondary buttons, and a dialog's confirm button lost its label on
  hover. Every confirmation names its action ("Delete agent", "Revoke
  grant", "Save policy") and says the same while it works; a destructive
  one starts with the focus on Cancel. The delete-cluster confirm reads
  "Delete cluster" while it waits for the name, and says why it waits; a
  destructive button that waits or works stays readable (slate with a
  dashed red edge) instead of fading to 2.2:1. "Remove address" in the
  notice settings is a destructive button, and rotating the signing secret
  starts on Cancel. A confirmation opened from a row's menu gives the focus
  back to that row's button, and when the action removed its own control
  (a revoked grant, a removed address, a deleted source or cluster, the
  last query tab but one) the focus goes to a stable place nearby or to
  the page's heading, not to the page as a whole.
  Revoke and Disable in a row's menu are red; Pause agent is not. A pressed
  button moves.
- When the page is too narrow for two readable panes (1024 px, or 1280 px
  with the full sidebar) Approvals shows the list, then the request at full
  width, as on a phone; the two panes cut names and clusters to nothing.
  Opening a request there is a step: Back and Escape return to the list,
  with its view and search, and to the row; Escape in the review note
  leaves the note first. The request's title takes the focus when it opens.
- History and the audit log use one time zone for dates: day headings, date
  presets and the date filter follow the zone the rows are shown in (set in
  Preferences) and name it ("GMT+5:30"); "Today" picked the UTC date while
  rows showed local time. Audit targets show names, linked to their page,
  with the id on hover: a person by email, a deleted agent by the name it
  had, an agent login or a policy by its cluster, a request by its short
  id; anything else by its kind and a short id. A time in an approval's
  preview reads whole, with its year and seconds, in the chosen zone
  (a time without a zone keeps its clock), with the value as sent a focus
  away; a date that does not exist is shown as sent.
- An empty list says when filters hide everything ("No queries match these
  filters") and offers to clear them, in History, Approvals, the audit log,
  Access, Clusters, Users and the discovered databases, apart from a list
  that is simply empty yet.
  Clearing is one step Back undoes, and the focus moves to the first
  filter. History and Access offer "Load more" only when there is more to
  load. A custom date range whose start is after its end is refused with a
  message, and Done waits until it is fixed. A date half typed or half
  deleted (a year of two digits too) leaves the applied range as it was,
  says so under the fields and makes Done wait; it used to drop that end
  of the range without a word. A date range written into the address by
  hand is checked as well: one that is not a date, or that runs backwards,
  is not applied, and the Date range button says why. A field is marked
  as wrong only once it is left: a year still being typed is
  not judged. Each empty Approvals view says what it holds.
- An unknown cluster has a page of its own ("Cluster not found") instead of
  "Resource not found · Try again", and so do an unknown agent, session,
  help document and address; each takes the focus at its heading. A
  cluster you may not open says so ("No access to this cluster") apart from
  one that is not there, and an address with a malformed id (a request
  link too) is "not found", not an error to retry. A network failure is
  said in plain words, not "Failed to fetch". The browser tab names the
  page, the most specific part first: an agent, a session, a request, a
  cluster's tab, a settings tab, the connect wizard, a help document, a
  page that is not found and a cluster or agent that could not be loaded.
  A new page takes the focus at its heading, also an agent's page, the
  agents list, a cluster still loading and another cluster in the
  console, and a dialog that opens another page leaves it there. The help
  page's back link returns to the console page you came from in the same
  browser tab, also after moving around its contents or to another
  document, and says "Open the console" when it was opened on its own.
- The command palette opens with an empty search each time, and Escape puts
  focus back on the control that opened it (the search button when it was
  opened from the keyboard), not on the page itself; choosing a page puts
  it on that page's heading. A dialog whose opener is gone (a menu item)
  gives the focus to its own way back, or to the page. The palette does not
  open over another dialog or an open list, closes when Back opens another
  page but not when a page's filter updates its address, is a combobox
  with a list of options that says how many it found (or that it found
  none), and its button is a whole touch target on a phone.
- Layout: the cluster header no longer moves between the Console tab and the
  other tabs in a window wider than 600 px, and a page filtered by a cluster
  keeps its heading in place; the expand chevrons in History stand in one
  column; cluster names in Agents no longer break inside a word on a phone,
  and lead to the cluster; search placeholders and the console's cluster
  picker are not cut, and a field's text too long for it ends in an
  ellipsis; an empty list in a picker says why (no projects, no clusters,
  still loading), once; the avatar button has the focus ring of the other
  controls; long SQL lines wrap on a phone.
- The documentation now says what happens to queued audit events at
  shutdown: the queue has five seconds to drain, and an event not written by
  then is logged in full as `audit_dead_letter` with the reason `shutdown
  deadline`. This was already so; it was not written down. No queued event
  is lost without that log line, as long as the log keeps ERROR lines of
  `vda_core::audit` and the stop grace period covers the HTTP drain plus
  those five seconds (a SIGKILL earlier loses the queue). The test of the
  shutdown drain no longer fails on a slow machine: it checks that each
  queued event is written or logged; another checks that on a healthy
  database every queued event is written.
- A health check that took less than a millisecond reads "<1 ms", not
  "0 ms" (the gateway counts whole milliseconds), on the Health tab, the
  cluster list, the overview and a connection test; a check that was not
  measured shows no latency.
- The web console follows the server: History marks an approved write
  ("Approved write", rows "changed", who ran it and a link to the approval)
  and a dry run, and its CSV export adds `kind` and `executed_by_email`; a statement that waited for a lock
  says another session holds the rows, and a refused login says the
  database is unavailable, read from `details.reason`; an approval that the
  lowered row limit stopped says so, and its write reads "Not run" in
  History and on the overview, whose recent activity leaves out dry runs;
  a MySQL cluster's policy says schema changes never run there. A run
  under a millisecond reads "<1 ms" in
  History, results, approvals and agent sessions. In History a long agent
  name no longer widens the Who column, Load more and a failed Try again
  no longer move the focus or the screen, and a Ctrl-click on "Link to
  query" no longer stops a later link from opening its query.
- Approvals: the counts on the views are those of the chosen cluster,
  follow a decision made elsewhere within seconds, and move at once after
  you decide an old request; fast typing in the search (also on Clusters)
  keeps every key; an empty search offers
  Clear filters; two quick closes of a request on a phone stay on
  Approvals; the last Load more keeps the focus in the list; a request
  that does not load names the browser tab so. Audit: the filter note no
  longer speaks of all events while loading, a leading space typed in the
  action filter goes, and "Check it" is said of one row. The custom date
  range no longer drops a five-digit year or the other half-typed date,
  and fits a short window.
- Query console: a failure answered for SQL you have since changed no
  longer offers Request approval or Run again for the new SQL, and after
  you clear the editor it says so; a restored favorite, a query brought
  from a link or a fix opened in a new tab starts without the last
  failure. Each query tab keeps its own undo. A new tab opened while you
  type starts empty, not with the starter query. When the schema cannot
  be read the editor's hint no longer asks you to pick a table, and a link
  to a cluster that is not in your list says so. Removing a favorite asks
  first; a search that finds no favorite offers Clear search. The history
  drawer says when each query ran, as History does. List columns quotes
  every name, so a column named like a keyword (`groups` on MySQL) runs.
  Cancel on a running query is a neutral button, not a red one.
- One time policy: every date and time in the console is written the same
  way on every page, in English whatever the browser's language, in the
  browser's time zone (or UTC, from Preferences), 24-hour, with the zone
  named. A time in a database row reads the same in the console's results
  as in an approval's preview ("2026-12-05 03:08:00 GMT+5:30"). A full
  time says its year when it is not this year, and always for an expiry,
  a last sign-in or a creation, so last year's date no longer reads as
  this year's. A relative time ("3 min ago") can be reached with the
  keyboard, which shows its exact time, and a screen reader hears that
  time too; it was in a mouse-only hover. A time more than a minute ahead
  of the clock reads "In 2 hr", not "Just now"; units read "min", "hr"
  and "days" everywhere ("Expires in 30 days", not "720h 0m"); further
  than 30 days, the date.
  History and the audit log left open past midnight move their rows from
  Today to Yesterday. A missing or broken time reads "Unknown" (or
  "Never" where there is none), never "Invalid Date" or "20789 days ago",
  and one row with a broken time no longer replaces all of History or the
  audit log with "Invalid time value". The Health tab says how long ago
  its check ran, as the agent login does.
- Shell and shared pieces: on a Mac only ⌘ K opens the command palette
  (Ctrl K stays the text field's); "?" over the open palette no longer
  opens the shortcuts; with no match the palette says "No matches" once
  and no longer says its list is open, and going round to the first
  result shows its group's name. A dialog opened from a sidebar link that
  a narrower window then hides gives the focus back to a control or the
  page heading. Back or Forward while the session-expired dialog is open no
  longer changes the page the next sign-in returns to. A focused time is
  heard once, one time tip shows at a time, a list's clock times (an
  agent session's steps) show their whole moment on focus as other times
  do, and a copied row no longer carries the hidden words. A time just
  over a minute ahead reads "In 1 min"; a date filter names the zone as
  its rows do ("EDT" for a July filter); a request's end that is not a
  real time or is in the future is no longer said ("Ran Jan 1, 2099"), on
  its row, in its header or in its timeline, and a check time that is not
  a real time reads "Check time unknown". A request's countdown is no
  longer read out every minute: a screen reader hears when under 5
  minutes remain and when it expires. A console result's time column
  shows a whole time with microseconds and a zone such as "GMT+5:30". The
  sign-in alert sits 16 px from the fields on both sides and gives the
  server's advice once ("Too many login attempts; try again later."); the
  demo signs in with an email in any case, as the server does. The
  overview says "No databases" for an agent without any, as the Agents
  list does, and "24 hours" as its sentences do.
- Smaller fixes in the web console: an approved write that the policy now
  denies reads a red Blocked in History and on the overview again, and
  History's opened row says "Tried by" for its person; only one the lowered
  row limit stopped reads "Not run". A refused login is told by its phrases
  ("is not permitted to log in", "no pg_hba.conf entry" and the others), so
  a table named `login_events` is no longer taken for one, and a reason the
  console does not know with no message no longer points at a message above.
  On the overview an agent's name and "for …" beside it both stay readable:
  when one line cannot hold both, "for …" takes a second line, and cut, it
  ends in an ellipsis and gives its whole text on hover, as an agent
  session's long first task and an agent's name cut in its badge now do too.
  A CIDR or pattern that is not valid is marked by a sign and the words "not
  valid", not by colour alone, and a long one wraps inside its list on a
  phone. A chosen segment, or a chosen tab in a page's tab strip (Settings,
  a cluster, Clusters, Approvals), no longer widens and moves the others,
  though a count that gains a digit may still move the tabs, and the
  console's query tabs,
  which are not bold, still move by 1 px. In a window wider than 600 px a
  page keeps room for a scroll bar, so a cluster's tabs stay put also where
  scroll bars take room. The Settings tab "Profile and preferences" is
  "Profile", and so is its item in the user menu. A placeholder too long for
  its field ends in an ellipsis. On Clusters `project_id=all` in the address
  is no filter, as "all" is for the other filters. A busy server's words get
  no full stop after a colon or an ellipsis, and only the word "wait" (not
  "awaiting") counts as advice to wait.
- The console's Format no longer freezes the browser tab for seconds on SQL
  with a run of tens of thousands of spaces in it, or with a string, quoted
  name, dollar-quoted body or block comment of thousands of lines. What it
  writes is unchanged.

## [0.3.0] - 2026-12-13

### Security

- Updated `serde_json` to 1.0.157 to address RUSTSEC-2026-0649,
  RUSTSEC-2026-0650 and RUSTSEC-2026-0659.

### Fixed

- A confirmed database commit keeps its successful result when a History
  update fails. The gateway retries metadata writes without replaying SQL.
  If the database stops responding during commit, the result can be
  `outcome_unknown`. Check the target before requesting the change again.
- Overview counts now match History visibility and the rolling 24-hour
  window. Cancelled, running and unknown attempts no longer count as
  completed. Unchecked databases no longer receive an all-clear.
- Review queues rank eligible requests by risk and expiry before paging.
  Approval searches and UTC date filters in History and Audit cover all
  matching records. Filtered empty states offer a way to clear filters.
- Editing SQL labels the previous result and its export. Cancelling a read
  no longer prompts a SQL correction.
- Closing an approval no longer pulls focus away from the user menu if
  you open it before navigation finishes.

### Added

- History, recent activity and CSV distinguish rolled-back previews from
  execution attempts and link related attempts by approval ID.
- Overview links directly to urgent work. The setup checklist collapses
  near completion. History and Audit reflow on narrow screens.
- The Helm chart defaults to ClientIP affinity and adds credential-based
  routing for ingress-nginx when enabled. Review the routing settings in
  [Deployment](docs/DEPLOYMENT.md) before upgrading. Cancellation and
  held results still depend on the original process being available.

### Upgrade

- The server applies migration `0014_execution_metadata.sql` at startup.
  Earlier History rows keep null execution metadata. The new
  `pending_history_completions` table holds deferred History updates.
  A full metadata outage can still prevent durable recording.

## [0.2.4] - 2026-12-06

### Security

- `EXPLAIN ANALYZE` of a write ran the write without the affected-row limit:
  PostgreSQL does not report the changed rows for it, so the gateway
  counted 0. A write nested in another statement (in `WITH`, a subquery, or
  the query of a `CREATE TABLE … AS`) escaped the limit the same way, and an
  approval request could preview "0 rows" and then change more. Both are now
  denied for people and agents, on PostgreSQL and MySQL (issues
  `explain_analyze_write` and `data_modifying_cte`).
- Who was affected: people with write access on PostgreSQL. Agents could not
  run these statements, and MySQL changed no rows.
- What changes: statements with two writes (for example
  `WITH d AS (DELETE … RETURNING …) INSERT …`) are denied; a stored request
  holding such a statement fails with `422 query_denied` when run; a `WITH`
  of reads before a write now warns as `write_after_with`. No migration.
- The console's `react-router` is 7.18.7 (was 7.18.4), which fixes
  GHSA-2rq8-3rm6-2w8f and GHSA-qhgm-jj2j-75wj. The console does not render
  on a server, where the first of them applies. The build tooling's
  `cross-spawn` is 7.1.2; it is not part of the console.

## [0.2.3] - 2026-12-01

### Added

- The demo starts without a clone. Each release carries `visp-gate-demo.yml`,
  one Compose file with the setup script, the scripted agent and the shop data
  inline:
  `curl -fsSLO https://github.com/visplabs/visp-gate/releases/latest/download/visp-gate-demo.yml && docker compose -f visp-gate-demo.yml up`.
  `scripts/demo-compose.sh` makes it from `deploy/demo/docker-compose.yml`,
  which now passes those files to the services as Compose `configs`. The demo
  needs Compose 2.23.1 or newer (was 2.20).
- CI runs the demo from `visp-gate-demo.yml` with the image it just built
  (`scripts/demo-smoke.sh`). It checks what the file may hold (the six
  services, named volumes only, one port on `127.0.0.1`), starts the demo the
  way a visitor does, runs the scripted agent, approves the agent's write as
  the reviewer, and requires that exactly the three promised orders changed.

### Fixed

- The demo guide says what `up` does: it prints the setup step and returns,
  and the demo keeps running until `down -v`. It no longer says to keep a
  first terminal open or to press Ctrl+C.
- The demo's small tools image is tagged with the release's version and is
  built, never pulled: a start no longer opens with "pull access denied for
  visp-gate-demo-tools", a later start needs no network and does not restart
  the gateway, and a newer release never runs on an older tools image.

## [0.2.2] - 2026-11-26

### Changed

- Console redesign. An approval reads as a decision: the next step and the
  risk, who asked and why, the rows a write changes before and after, the
  checks, one timeline, and actions that stay in view. A request that is
  approved but has not run says so ("Approved — not run yet", "Running").
- The console's brand reads "visp gate". A toast shows in the top bar's own
  band on a wide screen, and just under the top bar on a phone, so it never
  covers the project picker or a bar of actions.
- An agent's session has its own page: a summary, then a trail of its steps,
  with why each refused step was refused and what the agent was told.
- "Connect an agent" is a four-step page that makes the agent and its token,
  prints the command or config for Claude Code, Cursor or any MCP client, and
  shows the first call arrive.
- The overview puts agents first, with each one's live session, and shows
  what the gate did in three tiles, "At the gate": allowed and blocked in the
  last 24 hours, and held now. The agent page shows what the agent can reach,
  how the gate answers it, its sessions and its tokens.
- One vocabulary on every screen: Allowed, Masked, Held and Blocked, each a
  chip with an icon and a word. Agents and people have their own badges.
  Environments are slate tags, never a verdict colour; the console's run
  button wears its environment's tag.
- The README is rewritten around agents, with an MCP quickstart, a hero GIF
  and new screenshots. Printed MCP configs (the demo's setup step included)
  name the server `visp-gate`.

### Fixed

- The demo gateway no longer exits at start with code 1 and no message. It
  read the metadata password from a file with no final newline, and `read`
  returns 1 at end of file.
- The threat model no longer says an agent's call rate and the stops after
  refused queries or proposals are counted per node. Since 0.2.1 they are
  shared across nodes.

## [0.2.1] - 2026-11-25

### Changed

- The limits on one agent hold once for the agent, not once per node, when
  several gateway nodes share one metadata database: 120 tool calls a minute,
  the stop after 5 refused queries, one proposed write at a time, and the stop
  after refused proposals. They were kept in each node's memory before.
  Migration `0013_agent_limits`. Agents see the same numbers, codes and
  messages as before.

### Security

- `cookie` 0.18.3 for RUSTSEC-2026-0594. The gateway uses plain cookies only,
  so it was not affected.

## [0.2.0] - 2026-11-23

### Added

- A code of conduct, issue templates and a pull request template.
- The console reads its own documents at `/help/<name>` (for example
  `/help/api`), with a list of sections; About links there in place of the raw
  Markdown files.

- Notices to approvers: an outbound webhook, signed or in Slack's format, that
  says a request waits. Off by default; set up under Settings → Notices. A
  notice never holds SQL, rows or database errors. New optional setting
  `VISP_GATE_PUBLIC_URL` adds a link to the request. Migration `0010_notices`.
- Audit events `approval.expire` and, for a write that a lost node left
  running, `approval.failed` with `outcome_unknown`.
- A tamper-evident audit log. Every audit row is sealed into a keyed hash
  chain a few seconds after it is written. A row that is changed, deleted or
  put in afterwards, by someone who has the database but not the master key,
  is found by a background check, by "Verify now" on the Audit screen
  (`GET /audit/integrity`, `POST /audit/verify`) and by the new offline
  command `visp-gate verify-audit`. A link that is relabelled as another
  master key's, to hide a changed row, breaks the chain as well. The head of
  the chain is logged as `audit_checkpoint` (position, hash and key) to keep
  outside the database, and `verify-audit --expect-position … --expect-hash …
--expect-key-id …` checks a saved one. Audit events gain `seq` and
  `sealed`. New metrics `vda_audit_chain_*`. Migration `0011_audit_chain`
  numbers the existing rows; they are sealed in the background. The metadata
  database must be PostgreSQL 14 or newer.
- Audit event `agent_login.status` (`{from, to}`) when the check of a
  cluster's agent login changes its status, written once per change however
  many nodes check.
- A pre-flight bar in the console, always visible next to the Run button: the
  state of the safety check (Safe to run, Needs approval, Blocked), one
  sentence of why, and one next step: run, open the approval request, apply
  the guard's fix, or read who can help. It names exactly what the guard adds
  to the SQL, such as `LIMIT 1001`. The server makes it: the answer of
  `POST /clusters/:id/analyze` gains the field `preflight`, from the same
  lessons that give agents their `fix`, with the caller's access level. Every
  existing field of the answer is unchanged.
- The guard offers a fix for one kind of blocked statement: several
  statements that would each pass alone ("Keep the first statement").
- Agent sessions. The gateway records each tool call of an agent as a step
  (tool, task, SQL text, verdict, outcome, the fix it was given, never result
  rows) and groups the steps of one token into sessions. The owner and
  administrators read them on the agent's screen, where a session that is
  going on updates by itself and "Pause agent" is one click away, and with
  `GET /agents/:id/sessions` and `…/sessions/:id/steps?after=`. Steps are
  kept 30 days (`VISP_GATE_AGENT_STEPS_RETENTION_DAYS`). Migration
  `0012_agent_sessions`. New metrics `vda_agent_steps_*`.
- Agent tool `fetch_rows`: pages through the rows that one `run_query`
  already fetched and masked. `run_query` adds `next_cursor` and `rows_left`
  when its answer could not hold all rows. Nothing runs again and no query
  is taken from the budget. The rows are held in the node's memory only, for
  five minutes, within `VISP_GATE_HELD_RESULTS_MAX_BYTES` and
  `VISP_GATE_HELD_RESULTS_AGENT_MAX_BYTES`. New error code `result_expired`. New
  metrics `vda_held_results*`.

- A five-minute demo. Run this command from the repository root:

  `docker compose -f deploy/demo/docker-compose.yml up --build`

  It starts the gateway, a demo database and an agent that is ready to
  use it, with demo-only passwords and a master key made at the first start,
  on `127.0.0.1` only. `scripts/demo-seed.sh` sets it up through the public
  API. `scripts/demo-agent.sh` plays an agent at the agent door, prints each
  step, and exits non-zero when the gate does not behave as the demo says.
  `docs/DEMO.md` has the steps. `make demo` now starts this demo.

- A threat model (`docs/THREAT-MODEL.md`): the actors, the trust boundaries,
  and for each threat what the gate does, where the code or a test shows it,
  and what remains; with a list of what the gate does not protect against.
- A comparison of approaches (`docs/COMPARISON.md`): direct credentials, a
  read-only role, a generic SQL tool server, an access tool for people, and
  this gate, with when another approach is the better choice.
- The Helm chart and `docker-compose.yml` pass
  `VISP_GATE_AGENT_STEPS_RETENTION_DAYS`, `VISP_GATE_HELD_RESULTS_MAX_BYTES` and
  `VISP_GATE_HELD_RESULTS_AGENT_MAX_BYTES` (chart values
  `config.agentStepsRetentionDays`, `config.heldResultsMaxBytes` and
  `config.heldResultsAgentMaxBytes`).
- A `.dockerignore`, so that an image built in a working copy does not take
  in local build output or `node_modules`.

### Changed

- The product is now named visp-gate. The program, the Docker image and the
  Helm chart (`deploy/helm/visp-gate`) are `visp-gate`, and every setting
  starts with `VISP_GATE_` in place of `VDA_`, for example
  `VISP_GATE_MASTER_KEY`. The earlier names are not read any more. The notice
  headers are `X-Visp-Gate-*` in place of `X-VDA-*`, and the notice user agent
  is `visp-gate-notices/1`.
- The demo starts from the released image
  (`docker compose -f deploy/demo/docker-compose.yml up`). It builds the
  gateway from the checkout when the image cannot be pulled, or with
  `--build`.
- The audit queue is written in batches of up to 256 events in one statement
  instead of one event at a time, so many agents at full rate no longer fill
  it. Retries, dead letters and the drain at shutdown are as before.
- `GET /audit` pages on the last event of a page, not on its time, so an
  audit row with a time that is not a finite time no longer makes a page
  fail. The cursor stays an opaque string.
- The Audit screen shows the details the gateway records. It no longer looks
  for query SQL in an audit event: that is in History.
- The Run button moved from the editor toolbar into the pre-flight bar under
  the editor, and the safety panel no longer repeats the verdict in the
  console. When only an administrator can help, the bar has no button.
- Deleting an agent also deletes its sessions and steps.
- The README leads with the agent safety gate: what it is, the demo, the
  agent tools and the safety layers. Its screenshots show the current
  console, with two new ones: an agent's session and the preview of a write.
  The details of the `demo` profile of `docker-compose.yml` moved to
  `docs/DEPLOYMENT.md`.
- The reason a MySQL write has no preview now says what it means: the review
  cannot show which rows will change, and an approved statement runs as
  written on the rows that match when it runs. Agents read this text.

### Fixed

- The console, from a UI review of the 0.2.0 demo:
  - The project button shows the project in use, and Clusters keeps it.
  - On short screens the console page scrolls and the results stay usable.
    Below 1100 px the schema and safety panels open as drawers, one at a
    time, and keyboard shortcuts do not reach a query behind an open drawer.
  - The phone menu keeps the keyboard inside it, has a Close button, and
    returns focus to the menu button. Tablets get a 64 px rail.
  - Shortcut labels say Ctrl on Linux and Windows and ⌘ on Apple systems.
  - The approval timeline says "Awaiting execution" or "Not executed", and
    counts say "Loading…" while they load and "unavailable" after an error,
    with Retry.
  - Row actions stay in view on phones, filters wrap cleanly, the search
    icon no longer covers the text, and a filtered cluster list says
    "X of Y".
  - Empty states are centred; dialogs without a description no longer point
    to one; password forms carry the account name for password managers.
  - Text colour contrast in the editor and while the pre-flight check runs.
- The demo (`npm run dev:mock`) returns one real row for a query that reads
  no table, such as `SELECT 1`, marks sample table data as "Sample data", and
  suggests a `LIMIT` only for a query that reads a table.
- `NOTICE` named the Inter typeface, which the console no longer bundles. It
  now names Geist and Geist Mono and their license.

### Security

- `url` 2.5.9 for RUSTSEC-2026-0592 (stack overflow in `Url::origin()` on
  nested `blob:` URLs). The gateway calls it only on `http` and `https`
  addresses from its own settings.

## [0.1.0] - 2026-10-10

First public release.

### Added

- Whole-statement SQL analysis for PostgreSQL and MySQL (including MariaDB and
  managed variants), covering CTEs, subqueries and nested writes. Unsupported
  SQL fails closed.
- Read-only access by default; writes need a grant, a permitting policy and,
  by default, four-eyes approval. DDL always needs approval. Approvals expire
  after 24 hours and are claimed once at execution.
- Production protection: statement and lock timeouts, row, byte and
  affected-row caps, an optional `EXPLAIN` cost gate, per-cluster concurrency
  limits, read-replica routing and server-side cancellation.
- Advisory performance suggestions (`SELECT *`, unbounded reads,
  leading-wildcard `LIKE`, non-sargable filters, large `OFFSET`s and `IN`
  lists) with one-click fixes. Suggestions never change the verdict.
- Column masking, including DML `RETURNING`; expiring project and cluster
  grants; organization and cluster network allowlists; an append-only audit
  log with full query history.
- CSV and JSON result export with spreadsheet formula escaping.
- AWS discovery of RDS and Aurora across accounts and regions, with
  credential-verified import and drift detection.
- A single Rust binary with the React console embedded, a PostgreSQL metadata
  store, a distroless Docker image and a Helm chart.

[Unreleased]: https://github.com/visplabs/visp-gate/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/visplabs/visp-gate/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/visplabs/visp-gate/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/visplabs/visp-gate/compare/v0.2.4...v0.3.0
[0.2.4]: https://github.com/visplabs/visp-gate/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/visplabs/visp-gate/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/visplabs/visp-gate/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/visplabs/visp-gate/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/visplabs/visp-gate/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/visplabs/visp-gate/releases/tag/v0.1.0
