-- The reasoning effort a call ran at, now including `low`. The `effort`
-- column's check admits only medium, high and xhigh, and SQLite cannot change
-- a check without rebuilding the table, so new rows record the effort here
-- and leave `effort` NULL. Older rows keep their value in `effort`; read
-- COALESCE(effort_level, effort). Metadata only: an enum. Additive, so it is
-- safe to apply to a table that already holds rows.
ALTER TABLE calls ADD COLUMN effort_level TEXT CHECK (effort_level IN ('low', 'medium', 'high', 'xhigh'));
