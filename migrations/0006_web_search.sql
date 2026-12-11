-- Web search (a call made with `web: true`). Counts only: how many sources the
-- search returned, and how many findings or claims named a source it did not
-- return. No address, title, query or finding is ever stored. NULL for a call
-- that did not search. Additive, so it is safe to apply to a table that
-- already holds rows.
ALTER TABLE calls ADD COLUMN web_sources INTEGER CHECK (typeof(web_sources) IN ('integer', 'null') AND (web_sources IS NULL OR web_sources >= 0));
ALTER TABLE calls ADD COLUMN web_unmatched INTEGER CHECK (typeof(web_unmatched) IN ('integer', 'null') AND (web_unmatched IS NULL OR web_unmatched >= 0));
