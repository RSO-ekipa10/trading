-- Sent rows by age, for the hourly purge: without it every Pod read the whole table each hour, also with nothing due.
-- The build holds back writes to the outbox for as long as it takes, so an earlier version beside it waits a moment.
CREATE INDEX outbox_published_idx ON shared.outbox (published_at) WHERE published_at IS NOT NULL;
