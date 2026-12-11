-- Tables that belong to no single tenant. The ledger and everything derived from it live in migrations/tenant, once per
-- tenant schema (DM-01). Timestamps come from the service clock. The checks repeat the rules of the code (DM-10), and
-- nothing points outside this database (DM-02). shared.schema_migrations is created by the migrator, not by this file.

CREATE SCHEMA IF NOT EXISTS shared;

-- A row is written in the transaction that creates and migrates the tenant's schema, so a registered tenant always has
-- one and the startup migration can bring every schema to the same version.
CREATE TABLE shared.tenant_registry (
  tenant_id   uuid        NOT NULL,
  schema_name text        NOT NULL,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (tenant_id),
  CONSTRAINT tenant_registry_schema_key UNIQUE (schema_name),
  CONSTRAINT tenant_registry_schema_format CHECK (schema_name ~ '^tenant_[0-9a-f]{32}$'),
  -- The name follows from the id and from nothing else.
  CONSTRAINT tenant_registry_schema_matches_id CHECK (schema_name = 'tenant_' || replace(tenant_id::text, '-', ''))
);

-- Outbox (REL-01): a row is written with the change it reports and published by the relay afterwards.
CREATE TABLE shared.outbox (
  id           uuid        NOT NULL,
  -- Order of writing, which the relay publishes in. The rows of one market are written under that market's row lock, so
  -- seq follows its trade sequence; created_at is the application's time and may differ between pods.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  aggregate_id text        NOT NULL,
  subject      text        NOT NULL, -- broker subject, e.g. chance.trading.TradeExecuted.<tenantId>
  type         text        NOT NULL,
  payload      jsonb       NOT NULL, -- the complete CloudEvent
  created_at   timestamptz NOT NULL,
  published_at timestamptz,
  attempts     integer     NOT NULL DEFAULT 0,
  last_error   text,
  PRIMARY KEY (id)
);

-- Unsent rows only, so the relay's poll stays cheap however many sent rows are kept.
CREATE INDEX outbox_unpublished_idx ON shared.outbox (seq) WHERE published_at IS NULL;

-- Inbox (ADR-053, DM-06): the id of a handled event is stored in the transaction that applies it, so a redelivery
-- changes nothing. One consumer per kind of event; old entries are purged after the streams' retention plus a margin.
CREATE TABLE shared.inbox (
  consumer     text        NOT NULL,
  event_id     text        NOT NULL,
  event_type   text        NOT NULL,
  processed_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, event_id),
  CONSTRAINT inbox_consumer_length CHECK (char_length(consumer) BETWEEN 1 AND 100),
  CONSTRAINT inbox_event_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255)
);

CREATE INDEX inbox_processed_idx ON shared.inbox (processed_at);

-- The owner of a market. The market maker's endpoints name only a market and trading takes the tenant from here, never
-- from a token (ADR-019). Written after the tenant's market_state row, in the one lock order (TRD-08).
CREATE TABLE shared.market_directory (
  market_id  uuid        NOT NULL,
  tenant_id  uuid        NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (market_id),
  FOREIGN KEY (tenant_id) REFERENCES shared.tenant_registry (tenant_id)
);

CREATE INDEX market_directory_tenant_idx ON shared.market_directory (tenant_id);

-- The tenant a withdrawal was debited in. Its idempotency key lives inside one tenant's schema, so the same withdrawal
-- id arriving for another tenant is noticed only here. The first registration wins.
CREATE TABLE shared.withdrawal_directory (
  withdrawal_id uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  created_at    timestamptz NOT NULL,
  PRIMARY KEY (withdrawal_id),
  FOREIGN KEY (tenant_id) REFERENCES shared.tenant_registry (tenant_id)
);

-- Consumed events that failed too many deliveries in a row. The consumer stores the message here and acknowledges it,
-- so one failing event cannot block the rest of its stream; an operator replays the rows through the same handler. The
-- stream sequence identifies a message even when its body is not JSON.
CREATE TABLE shared.parked_events (
  consumer        text        NOT NULL,
  stream_sequence bigint      NOT NULL,
  subject         text        NOT NULL,
  payload         text        NOT NULL, -- the raw body as UTF-8 text
  reason          text        NOT NULL, -- the last error, never a token
  deliveries      integer     NOT NULL,
  parked_at       timestamptz NOT NULL,
  PRIMARY KEY (consumer, stream_sequence),
  CONSTRAINT parked_events_consumer_length CHECK (char_length(consumer) BETWEEN 1 AND 100),
  CONSTRAINT parked_events_stream_sequence_positive CHECK (stream_sequence >= 1),
  CONSTRAINT parked_events_deliveries_positive CHECK (deliveries >= 1)
);

CREATE INDEX parked_events_parked_idx ON shared.parked_events (parked_at);
