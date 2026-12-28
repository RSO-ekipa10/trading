-- The trades by time, for the limits of trades in 24 hours: every trade asks whether its organization and its trader have
-- made so many since yesterday. Without the first index that reads the whole ledger, without the second one every trade
-- the user has ever made. The build holds back appends to the ledger for as long as it takes, so an earlier version
-- beside it waits a moment.
CREATE INDEX ledger_events_trades_idx ON ledger_events (recorded_at) WHERE type IN ('SharesBought', 'SharesSold');
CREATE INDEX ledger_events_user_trades_idx ON ledger_events (stream_id, recorded_at) WHERE type IN ('SharesBought', 'SharesSold');
