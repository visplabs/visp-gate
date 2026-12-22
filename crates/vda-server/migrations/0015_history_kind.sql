-- What kind of run a history entry records. A dry run is a write that ran
-- and was rolled back to preview it; an approved write ran after a person
-- approved it, and `executed_by` is the person who ran it (`user_id` stays
-- the person whose request it was). Entries written before this migration
-- are all `query`: an earlier dry run is told only by its task text,
-- "Dry run, rolled back". The request's `approval_id` is added by 0014.
--
-- One statement, so the table is locked once and briefly: a column with a
-- constant default is not written into the rows, and the two constraints are
-- added NOT VALID, so no row is read here. 0016 checks the rows under a lock
-- that lets reads and writes go on, and 0017 builds the index.
-- Older nodes keep writing during a rolling upgrade: every new column has a
-- default or may be null.
--
-- The ALTER needs ACCESS EXCLUSIVE for an instant, but waits for every open
-- transaction that has used the table, and every later read and write of
-- history waits behind it. lock_timeout bounds that. It applies to each
-- lock that the statement waits for: first query_history, then users (for
-- the foreign key, while query_history is already held), so history can
-- wait up to twice the timeout, about 4 s; that stays under the 5 s that a
-- request of a running node waits for a pooled connection. When the time
-- is up the migration fails, nothing is applied, the node logs why and
-- exits, and starts again when its supervisor restarts it, and other nodes
-- go on serving.
SET LOCAL lock_timeout = '2s';
ALTER TABLE query_history
 ADD COLUMN kind text NOT NULL DEFAULT 'query',
 ADD COLUMN executed_by uuid,
 ADD COLUMN executed_by_email text,
 ADD CONSTRAINT query_history_kind_check CHECK (kind IN ('query','dry_run','approved_write')) NOT VALID,
 ADD CONSTRAINT query_history_executed_by_fkey FOREIGN KEY (executed_by)
  REFERENCES users(id) ON DELETE SET NULL NOT VALID;
