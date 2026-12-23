-- A market may be resolved INVALID: every share of it is voided, the traders are refunded and the creator gets the rest
-- (src/domain/settlement.ts). The ledger records it with PositionRefunded on a user stream and BotVoided on the market's
-- bot stream. The constraints keep their names and only allow more, so every stored row passes the new checks.

ALTER TABLE ledger_events
  DROP CONSTRAINT ledger_events_type_values,
  ADD CONSTRAINT ledger_events_type_values CHECK (type IN (
    'CreditsGranted', 'DepositCredited', 'WithdrawalDebited', 'WithdrawalRefunded', 'MarketFundingPaid',
    'SharesBought', 'PositionSettled', 'PositionRefunded', 'HoldingsReturned',
    'BotFunded', 'BotSharesSold', 'BotSettled', 'BotVoided', 'BotHoldingsReturned',
    'PairsRedeemed'
  ));

ALTER TABLE ledger_events
  DROP CONSTRAINT ledger_events_type_matches_stream,
  ADD CONSTRAINT ledger_events_type_matches_stream CHECK (
    CASE
      WHEN type IN ('BotFunded', 'BotSharesSold', 'BotSettled', 'BotVoided', 'BotHoldingsReturned') THEN stream_id LIKE 'bot:%'
      WHEN type = 'PairsRedeemed' THEN true
      ELSE stream_id LIKE 'account:%'
    END
  );

ALTER TABLE market_state
  DROP CONSTRAINT market_state_outcome_values,
  ADD CONSTRAINT market_state_outcome_values CHECK (outcome IN ('YES', 'NO', 'INVALID'));

-- A refund sums what each user paid into one market (marketPayments). Only the two event types that move credits
-- between a user and a market are indexed, by market, so the sum does not read the whole ledger.
CREATE INDEX ledger_events_market_payments_idx ON ledger_events ((data ->> 'marketId'), stream_id)
  WHERE type IN ('SharesBought', 'PairsRedeemed');
