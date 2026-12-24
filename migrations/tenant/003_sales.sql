-- A trader may sell shares back while the market is open. The ledger records a sale with SharesSold on the trader's
-- stream (the bot's stream has BotSharesSold, as for a buy). The list of types only grows, so every stored row passes;
-- the rule of which stream holds which type already puts SharesSold on a user stream.

ALTER TABLE ledger_events
  DROP CONSTRAINT ledger_events_type_values,
  ADD CONSTRAINT ledger_events_type_values CHECK (type IN (
    'CreditsGranted', 'DepositCredited', 'WithdrawalDebited', 'WithdrawalRefunded', 'MarketFundingPaid',
    'SharesBought', 'SharesSold', 'PositionSettled', 'PositionRefunded', 'HoldingsReturned',
    'BotFunded', 'BotSharesSold', 'BotSettled', 'BotVoided', 'BotHoldingsReturned',
    'PairsRedeemed'
  ));

-- A refund counts the proceeds of sales among what a user took out of a market (marketPayments), so the index holds them.
DROP INDEX ledger_events_market_payments_idx;

CREATE INDEX ledger_events_market_payments_idx ON ledger_events ((data ->> 'marketId'), stream_id)
  WHERE type IN ('SharesBought', 'SharesSold', 'PairsRedeemed');
