-- Payments kernel: server-side charges (paymentsService.chargeTestOrSaved,
-- docs/payments.md "Server-side charges"). Matches
-- src/Services/Payments/ServerChargeTable.ts exactly.
--
-- One row per app payment reference, mapped to the Stripe PaymentIntent that
-- pays it, so a repeat of the same reference reuses that PaymentIntent
-- instead of charging again, long after Stripe has forgotten the
-- Idempotency-Key (about 24 hours). charge_key is random per row: the Stripe
-- key derived from it never collides with another app on the same account.

CREATE TABLE server_charges (
    reference text PRIMARY KEY,
    charge_key text NOT NULL,
    amount_minor_units integer NOT NULL,
    currency text NOT NULL,
    attempt integer NOT NULL,
    attempt_started_at timestamptz NOT NULL,
    payment_intent_id text,
    status text,
    row_created_at timestamptz NOT NULL DEFAULT now(),
    row_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX server_charges_charge_key_unique ON server_charges (charge_key);
CREATE UNIQUE INDEX server_charges_payment_intent_id_unique ON server_charges (payment_intent_id);
