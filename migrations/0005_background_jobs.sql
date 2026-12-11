-- Background jobs: a call made with `background` returns a ticket at once and
-- runs in a Durable Object. These columns and this table record how each job
-- went. Metadata only: flags, enums, times, a hash and numbers. Additive, so
-- it is safe to apply to tables that already hold rows; older rows keep NULL.
ALTER TABLE calls ADD COLUMN background INTEGER CHECK (background IN (0, 1));
-- A hash of who started the job, so that the jobs one caller has running can be counted.
ALTER TABLE calls ADD COLUMN owner_key TEXT CHECK (length(owner_key) = 32 AND owner_key NOT GLOB '*[^0-9a-f]*');
-- When the result was handed to its caller. NULL for a result nobody collected.
ALTER TABLE calls ADD COLUMN collected_at TEXT CHECK (length(collected_at) <= 30);

CREATE INDEX IF NOT EXISTS calls_by_owner_key ON calls (owner_key, status);

-- One row per step of a job, written when the step starts and updated when it
-- ends. A step that started and never ended is how a job that the platform
-- stopped shows up (for example for using too much CPU time): the row stays
-- at 'started' until the job is found dead, and is then marked 'lost'.
-- `wall_ms` is elapsed time. A Worker cannot read its own CPU time.
CREATE TABLE IF NOT EXISTS job_steps (
  call_id TEXT NOT NULL CHECK (length(call_id) = 36),
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer'),
  step TEXT NOT NULL CHECK (step IN ('accept', 'second', 'chairman', 'seal', 'collect', 'expire')),
  status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed', 'timed_out', 'lost')),
  error TEXT CHECK (length(error) <= 40 AND error NOT GLOB '*[^a-z_]*'),
  started_at TEXT NOT NULL CHECK (length(started_at) <= 30),
  wall_ms INTEGER CHECK (typeof(wall_ms) IN ('integer', 'null')),
  PRIMARY KEY (call_id, seq)
);
