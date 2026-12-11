-- The call log. One row per successful tool call. Metadata only: there is no
-- column that could hold a question, an answer or any other content, and the
-- checks below hold that at the database as well as in the code.
CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY CHECK (length(call_id) = 36),
  timestamp TEXT NOT NULL CHECK (length(timestamp) <= 30),
  tool TEXT NOT NULL CHECK (tool IN ('independent_view', 'challenge', 'chairman', 'full_review')),
  second_model TEXT CHECK (length(second_model) <= 100),
  chairman_model TEXT CHECK (length(chairman_model) <= 100),
  lens TEXT CHECK (length(lens) <= 40),
  effort TEXT CHECK (effort IN ('medium', 'high', 'xhigh')),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) <= 16),
  author TEXT CHECK (author IN ('claude', 'user')),
  challenge_verdict TEXT CHECK (challenge_verdict IN ('agree', 'partly_disagree', 'disagree')),
  n_disagreements INTEGER CHECK (typeof(n_disagreements) IN ('integer', 'null')),
  n_fact_disagreements INTEGER CHECK (typeof(n_fact_disagreements) IN ('integer', 'null')),
  chairman_pick TEXT CHECK (chairman_pick IN ('claude', 'second', 'no_clear_difference')),
  cost_usd REAL CHECK (typeof(cost_usd) IN ('real', 'integer', 'null')),
  latency_ms INTEGER CHECK (typeof(latency_ms) IN ('integer', 'null')),
  changed_answer INTEGER CHECK (changed_answer IN (0, 1)),
  rating TEXT CHECK (rating IN ('useful', 'noise'))
);

CREATE INDEX IF NOT EXISTS calls_by_time ON calls (timestamp);
