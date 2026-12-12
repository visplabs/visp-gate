-- Legacy rows remain unclassified. A preview precedes approval insertion and
-- can fail without creating a request, so the correlation ID is not a FK.
ALTER TABLE query_history
    ADD COLUMN execution_kind text CHECK (execution_kind IN ('preview', 'execution')),
    ADD COLUMN approval_id uuid;

-- Only populated if finalization fails. Never store replayable commands here.
CREATE TABLE pending_history_completions (
    history_id uuid PRIMARY KEY REFERENCES query_history(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('ok','blocked','error','cancelled','unknown')),
    row_count bigint,
    elapsed_ms bigint NOT NULL,
    error text
);
