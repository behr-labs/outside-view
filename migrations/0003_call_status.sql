-- A row is now written when a call starts and updated when it ends, so a call
-- the client gave up on still leaves a trace. Metadata only: enums, counts,
-- short identifiers and a hash. Additive, so it is safe to apply to a table
-- that already holds rows; older rows keep NULL and are read as completed.
ALTER TABLE calls ADD COLUMN status TEXT CHECK (status IN ('started', 'completed', 'failed', 'timed_out', 'cancelled', 'abandoned'));
-- The code of the error that ended the call: lower-case letters and underscores only.
ALTER TABLE calls ADD COLUMN error TEXT CHECK (length(error) <= 40 AND error NOT GLOB '*[^a-z_]*');
ALTER TABLE calls ADD COLUMN degraded TEXT CHECK (degraded IN ('second_opinion_empty', 'chairman_failed', 'chairman_deferred'));
ALTER TABLE calls ADD COLUMN finished_at TEXT CHECK (length(finished_at) <= 30);
ALTER TABLE calls ADD COLUMN budget_ms INTEGER CHECK (typeof(budget_ms) IN ('integer', 'null'));
-- A hash of who called and the request's own ID, so that a cancel message,
-- which arrives as a separate request, can find the call it is about.
ALTER TABLE calls ADD COLUMN request_key TEXT CHECK (length(request_key) = 32 AND request_key NOT GLOB '*[^0-9a-f]*');

CREATE INDEX IF NOT EXISTS calls_by_request_key ON calls (request_key);

-- One row per model call a tool call made: which model and provider served
-- it, how long it took, what it used and cost. `started_ms` is the offset from
-- the start of the tool call, so stages that ran at the same time show as such.
CREATE TABLE IF NOT EXISTS call_stages (
  call_id TEXT NOT NULL CHECK (length(call_id) = 36),
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer'),
  stage TEXT NOT NULL CHECK (stage IN ('second', 'chairman')),
  model TEXT NOT NULL CHECK (length(model) <= 100),
  model_served TEXT CHECK (length(model_served) <= 100),
  provider_served TEXT CHECK (length(provider_served) <= 40),
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'timed_out')),
  error TEXT CHECK (length(error) <= 40 AND error NOT GLOB '*[^a-z_]*'),
  started_ms INTEGER NOT NULL CHECK (typeof(started_ms) = 'integer'),
  latency_ms INTEGER NOT NULL CHECK (typeof(latency_ms) = 'integer'),
  attempts INTEGER CHECK (typeof(attempts) IN ('integer', 'null')),
  prompt_tokens INTEGER CHECK (typeof(prompt_tokens) IN ('integer', 'null')),
  completion_tokens INTEGER CHECK (typeof(completion_tokens) IN ('integer', 'null')),
  reasoning_tokens INTEGER CHECK (typeof(reasoning_tokens) IN ('integer', 'null')),
  cost_usd REAL CHECK (typeof(cost_usd) IN ('real', 'integer', 'null')),
  PRIMARY KEY (call_id, seq)
);
