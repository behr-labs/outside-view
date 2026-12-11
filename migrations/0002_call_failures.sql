-- Why a call produced nothing usable, and how many model calls it took.
-- Metadata only: an enum and a count. Additive, so it is safe to apply to a
-- table that already holds rows; older rows keep NULL in both columns.
ALTER TABLE calls ADD COLUMN failure TEXT CHECK (failure IN ('empty_answer', 'parse_failed', 'chairman_failed'));
ALTER TABLE calls ADD COLUMN attempts INTEGER CHECK (typeof(attempts) IN ('integer', 'null'));
