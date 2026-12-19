-- What the platform reported about each message the app sent (bounces,
-- complaints, deliveries), from the signed mail.delivery events it posts to
-- mail__request__api (docs/mail.md). Matches
-- src/Services/Mail/MailDeliveryTable.ts exactly.
--
-- mail_deliveries: one row per message, keyed by the gateway's message id
-- (mmg_...), findable by the send's idempotency key. mail_delivery_events:
-- each event once, so a repeated delivery changes nothing; handled_at stays
-- null until the app's handlers have run (a retry runs them again).

CREATE TABLE mail_deliveries (
    message_id text PRIMARY KEY,
    idempotency_key text,
    delivery text NOT NULL,
    detail text,
    recipients jsonb NOT NULL,
    reported_at timestamptz NOT NULL,
    event_id text NOT NULL,
    row_created_at timestamptz NOT NULL DEFAULT now(),
    row_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX mail_deliveries_idempotency_key_idx ON mail_deliveries (idempotency_key);

CREATE TABLE mail_delivery_events (
    event_id text PRIMARY KEY,
    message_id text NOT NULL,
    delivery text NOT NULL,
    reported_at timestamptz NOT NULL,
    changed boolean NOT NULL,
    handled_at timestamptz,
    row_created_at timestamptz NOT NULL DEFAULT now()
);
