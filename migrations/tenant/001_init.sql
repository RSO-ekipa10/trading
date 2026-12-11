-- The tables of one tenant. The migrator runs this file once per tenant schema with that schema as the only entry of the
-- search path, so the names are not qualified: a tenant's schema holds nothing of another tenant, and a forgotten tenant
-- filter cannot reach foreign rows (DM-01).
-- Quantities are micro-units in bigint columns (1 credit = 10^6 microcredits, 1 share = 10^6 microshares, ADR-055);
-- prices are microcredits per share on the grid 10 000 to 990 000 in steps of 10 000. The domain refuses the same
-- things first; the constraints are the last guard (DM-10), so a bug in a use case stops here and corrupts nothing.

-- The ledger (DM-07, ADR-056): an append-only event store with one stream per user account ("account:<userId>") and one
-- per market's bot account ("bot:<marketId>"). Balances and positions below are projections of it, written in the
-- transaction of the append and rebuildable by replay.
CREATE TABLE ledger_events (
  -- Order of appending within the schema; the replay reads by it.
  position     bigint      GENERATED ALWAYS AS IDENTITY,
  -- A user id is the identity provider's subject, so only control characters are refused here; the domain checks the rest.
  stream_id    text        NOT NULL,
  -- 1, 2, ... per stream. An append names the version it expects, and UNIQUE (stream_id, version) settles a race.
  version      integer     NOT NULL,
  type         text        NOT NULL,
  -- grantId, depositId, withdrawalId, tradeId or marketId; "<marketId>/<streamId>" for PositionSettled and
  -- "<redemptionId>/<streamId>" for PairsRedeemed (businessKeyOf in src/domain/ledger.ts).
  business_key text        NOT NULL,
  data         jsonb       NOT NULL,
  -- Ids only (DM-14): who and what caused the event.
  meta         jsonb       NOT NULL,
  recorded_at  timestamptz NOT NULL,
  PRIMARY KEY (position),
  CONSTRAINT ledger_events_stream_id_format CHECK (
    stream_id ~ '^account:[^\x01-\x1f\x7f]{1,255}$'
    OR stream_id ~ '^bot:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT ledger_events_version_positive CHECK (version >= 1),
  CONSTRAINT ledger_events_type_values CHECK (type IN (
    'CreditsGranted', 'DepositCredited', 'WithdrawalDebited', 'WithdrawalRefunded', 'MarketFundingPaid',
    'SharesBought', 'PositionSettled', 'HoldingsReturned',
    'BotFunded', 'BotSharesSold', 'BotSettled', 'BotHoldingsReturned',
    'PairsRedeemed'
  )),
  CONSTRAINT ledger_events_business_key_length CHECK (char_length(business_key) BETWEEN 1 AND 512),
  CONSTRAINT ledger_events_data_object CHECK (jsonb_typeof(data) = 'object'),
  CONSTRAINT ledger_events_meta_keys CHECK (jsonb_typeof(meta) = 'object' AND meta ?& ARRAY['correlationId', 'causationId', 'actor']),
  CONSTRAINT ledger_events_stream_version_key UNIQUE (stream_id, version),
  -- Whatever the code above does: a deposit is credited once, a withdrawal debited and refunded once, a market funded
  -- and settled once, a trade recorded once.
  CONSTRAINT ledger_events_type_business_key_key UNIQUE (type, business_key),
  -- The rule of evolve() in src/domain/ledger.ts: bot events sit on bot streams, PairsRedeemed on either, the rest on
  -- user streams.
  CONSTRAINT ledger_events_type_matches_stream CHECK (
    CASE
      WHEN type IN ('BotFunded', 'BotSharesSold', 'BotSettled', 'BotHoldingsReturned') THEN stream_id LIKE 'bot:%'
      WHEN type = 'PairsRedeemed' THEN true
      ELSE stream_id LIKE 'account:%'
    END
  )
);

-- Append-only (DM-07): an UPDATE, DELETE or TRUNCATE is refused whichever statement or tool sends it.
-- Known gap (ADR-056): the one database role "trading" owns this table, so grants cannot limit it and its owner could
-- drop the trigger. The rule therefore holds for the service's own code paths and against mistakes, not against someone
-- who holds the credentials; a migration owner role next to a login role with SELECT and INSERT would close it.
CREATE FUNCTION ledger_events_append_only() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_events is append-only: % is refused', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_events_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_events
  FOR EACH ROW EXECUTE FUNCTION ledger_events_append_only();

CREATE TRIGGER ledger_events_no_truncate
  BEFORE TRUNCATE ON ledger_events
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_events_append_only();

REVOKE UPDATE, DELETE, TRUNCATE ON ledger_events FROM PUBLIC;

-- Projection: one row per stream with its balance.
CREATE TABLE accounts (
  stream_id     text        NOT NULL,
  kind          text        NOT NULL,
  -- The user of a user account; the market's creator for a bot account, who gets its holdings back at settlement.
  owner_id      text,
  -- The market of a bot account, null for a user account.
  market_id     uuid,
  balance_micro bigint      NOT NULL,
  -- Version of the last event folded in. At least 1: a row exists only after the stream's first event.
  version       integer     NOT NULL,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  PRIMARY KEY (stream_id),
  CONSTRAINT accounts_stream_id_format CHECK (
    stream_id ~ '^account:[^\x01-\x1f\x7f]{1,255}$'
    OR stream_id ~ '^bot:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT accounts_kind_values CHECK (kind IN ('user', 'bot')),
  CONSTRAINT accounts_owner_id_length CHECK (char_length(owner_id) BETWEEN 1 AND 255),
  CONSTRAINT accounts_balance_not_negative CHECK (balance_micro >= 0),
  CONSTRAINT accounts_version_positive CHECK (version >= 1),
  CONSTRAINT accounts_bot_iff_market CHECK ((kind = 'bot') = (market_id IS NOT NULL)),
  CONSTRAINT accounts_user_stream_matches_owner CHECK (kind <> 'user' OR (owner_id IS NOT NULL AND stream_id = 'account:' || owner_id)),
  CONSTRAINT accounts_bot_stream_matches_market CHECK (kind <> 'bot' OR stream_id = 'bot:' || market_id::text)
);

-- A tenant admin's portfolio lists the markets whose bot accounts the admin owns.
CREATE INDEX accounts_bot_owner_idx ON accounts (owner_id) WHERE kind = 'bot';

-- Projection: the shares an account holds per market. A row exists only while some share is held (the code deletes a
-- position that reaches zero). Bot accounts have rows too; settlement never treats them as holders (holdersOf filters
-- on accounts.kind).
CREATE TABLE positions (
  stream_id  text        NOT NULL,
  market_id  uuid        NOT NULL,
  yes_micro  bigint      NOT NULL,
  no_micro   bigint      NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (stream_id, market_id),
  FOREIGN KEY (stream_id) REFERENCES accounts (stream_id),
  CONSTRAINT positions_yes_not_negative CHECK (yes_micro >= 0),
  CONSTRAINT positions_no_not_negative CHECK (no_micro >= 0),
  CONSTRAINT positions_not_empty CHECK (yes_micro > 0 OR no_micro > 0)
);

-- Settlement looks up the holders of one market.
CREATE INDEX positions_market_idx ON positions (market_id);

-- trading's copy of a market (EP-2, DM-04, DM-12): status and close time decide on orders without a call to markets, the
-- question feeds the portfolio, and the trade sequence orders the bot's updates. Written by the funding call and by
-- markets' lifecycle events, which change status and version only for a higher version (DM-04).
CREATE TABLE market_state (
  market_id            uuid        NOT NULL,
  -- markets' version of the last lifecycle event applied; 0 while only the funding call is known.
  version              integer     NOT NULL DEFAULT 0,
  -- "funded": the funding call arrived, MarketOpened has not.
  status               text        NOT NULL,
  question             text,
  close_time           timestamptz,
  starting_price_micro bigint,
  creator_id           text,
  -- Null until the funding call.
  funding_micro        bigint,
  outcome              text,
  -- Plus one for every trade; the bot replaces its offers based on it (ADR-041).
  trade_sequence       bigint      NOT NULL DEFAULT 0,
  funded_at            timestamptz,
  opened_at            timestamptz,
  closed_at            timestamptz,
  resolved_at          timestamptz,
  settled_at           timestamptz,
  payout_total_micro   bigint,
  returned_micro       bigint,
  updated_at           timestamptz NOT NULL,
  PRIMARY KEY (market_id),
  CONSTRAINT market_state_version_not_negative CHECK (version >= 0),
  CONSTRAINT market_state_status_values CHECK (status IN ('funded', 'open', 'closed', 'resolved')),
  CONSTRAINT market_state_question_length CHECK (char_length(question) BETWEEN 1 AND 200),
  CONSTRAINT market_state_starting_price_grid CHECK (starting_price_micro BETWEEN 10000 AND 990000 AND starting_price_micro % 10000 = 0),
  CONSTRAINT market_state_creator_id_length CHECK (char_length(creator_id) BETWEEN 1 AND 255),
  CONSTRAINT market_state_funding_positive CHECK (funding_micro > 0),
  CONSTRAINT market_state_outcome_values CHECK (outcome IN ('YES', 'NO')),
  CONSTRAINT market_state_trade_sequence_not_negative CHECK (trade_sequence >= 0),
  CONSTRAINT market_state_payout_not_negative CHECK (payout_total_micro >= 0),
  CONSTRAINT market_state_returned_not_negative CHECK (returned_micro >= 0),
  -- An outcome exists exactly when the market is resolved.
  CONSTRAINT market_state_outcome_iff_resolved CHECK ((outcome IS NOT NULL) = (status = 'resolved')),
  -- Only a resolved market is settled; settled_at is set once and never cleared.
  CONSTRAINT market_state_settled_only_resolved CHECK (settled_at IS NULL OR status = 'resolved')
);

-- The market maker lists open markets by status, ordered by id.
CREATE INDEX market_state_status_idx ON market_state (status, market_id);

-- The bot's resting offers (ADR-019, ADR-041). The whole book is replaced at once, so the table holds the rows of the
-- latest PUT less what trades consumed: one offer per side and price.
CREATE TABLE bot_orders (
  market_id          uuid        NOT NULL,
  side               text        NOT NULL,
  price_micro        integer     NOT NULL,
  shares_micro       bigint      NOT NULL,
  -- The trade sequence the offers were priced on; a fill keeps it (information only).
  priced_on_sequence bigint,
  placed_at          timestamptz NOT NULL,
  PRIMARY KEY (market_id, side, price_micro),
  FOREIGN KEY (market_id) REFERENCES market_state (market_id),
  CONSTRAINT bot_orders_side_values CHECK (side IN ('YES', 'NO')),
  CONSTRAINT bot_orders_price_grid CHECK (price_micro BETWEEN 10000 AND 990000 AND price_micro % 10000 = 0),
  CONSTRAINT bot_orders_shares_positive CHECK (shares_micro > 0),
  CONSTRAINT bot_orders_priced_on_sequence_not_negative CHECK (priced_on_sequence >= 0)
);

-- Idempotency keys (REL-03). The scope separates the uses: "order:<userId>" (a key belongs to its user), "funding" (the
-- key is the market id) and "debit" (the key is the withdrawal id). The transaction that does the work inserts and
-- completes the key, so a rolled-back request leaves none behind. Order keys are purged after ORDER_KEY_RETENTION_MS;
-- funding and debit keys are business keys and stay.
CREATE TABLE idempotency_keys (
  scope        text        NOT NULL,
  key          text        NOT NULL,
  -- Fingerprint of the request: the same key with another request is refused (422 idempotency_key_reused).
  request_hash text        NOT NULL,
  -- The answer to replay; null only while the claiming transaction is still running.
  result       jsonb,
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (scope, key),
  CONSTRAINT idempotency_keys_scope_length CHECK (char_length(scope) BETWEEN 1 AND 300),
  CONSTRAINT idempotency_keys_key_length CHECK (char_length(key) BETWEEN 1 AND 255),
  CONSTRAINT idempotency_keys_request_hash_length CHECK (char_length(request_hash) BETWEEN 1 AND 128)
);

CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
