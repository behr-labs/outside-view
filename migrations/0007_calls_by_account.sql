-- For counting the calls one account made in the last hour. Every call now has
-- an `owner_key`, not only a background one. Additive: an index alone, so it is
-- safe to apply to a table that already holds rows.
CREATE INDEX IF NOT EXISTS calls_by_owner_and_time ON calls (owner_key, timestamp);
