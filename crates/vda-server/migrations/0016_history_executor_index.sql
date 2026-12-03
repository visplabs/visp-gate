-- The approved writes a person ran, for their history. Built in a
-- transaction of its own, under SHARE: history can be read while it is
-- built, and writes to history wait for it (0.1 to 0.6 s measured on a
-- laptop with 1,000,000 rows, 650 MB; more on a busy server). It is not
-- built CONCURRENTLY: such a build waits for every open transaction in the
-- database, and a node that waits for the migration lock at the same time
-- holds one, so the two would deadlock. Its lock waits only for transactions
-- that write query_history (a backup that only reads does not stop it), and,
-- as in 0014, the wait is bounded.
SET LOCAL lock_timeout = '2s';
CREATE INDEX history_executor_time
 ON query_history(executed_by,created_at DESC,id DESC) WHERE executed_by IS NOT NULL;
