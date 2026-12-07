-- Check the existing rows against the constraints that 0014 added. This
-- reads the whole table, under SHARE UPDATE EXCLUSIVE: reads and writes of
-- history go on meanwhile, and new rows are checked as they are written.
-- Its wait for the lock is not bounded, on purpose: it stalls no query, and
-- waits only behind a VACUUM, ANALYZE or schema change of query_history
-- (autovacuum gives way to it; a manual VACUUM does not). With a timeout the
-- node would restart over and over until that ended, instead of starting as
-- soon as it ends. Meanwhile the node does not serve, and holds the
-- migration lock, so other starting nodes wait too.
ALTER TABLE query_history
 VALIDATE CONSTRAINT query_history_kind_check,
 VALIDATE CONSTRAINT query_history_executed_by_fkey;
