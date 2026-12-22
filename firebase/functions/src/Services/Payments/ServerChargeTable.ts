import { integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core"

/**
 * One row per server-side charge reference (migration 20261217T140000,
 * docs/payments.md "Server-side charges"): the app's own payment reference
 * mapped to the Stripe PaymentIntent that pays it. A repeat of the same
 * reference, a day or a month later, reuses that PaymentIntent instead of
 * charging again; Stripe's own Idempotency-Key is forgotten after about 24
 * hours, this row is not.
 *
 * Defined in the Payments service surface rather than in Data/, like
 * MailDeliveryTable.ts: a project refreshed onto this kernel keeps its own
 * Data/, and the services must compile against it.
 * Data/KernelTables/ServerCharge.ts re-exports it for the drift check.
 */
export const serverChargesTable = pgTable(
    "server_charges",
    {
        /** The app's own payment reference, e.g. `ride:${rideId}`. One payment per reference. */
        reference: text("reference").primaryKey(),
        /**
         * Random, minted once with the row ("sbc_<uuid>"). The Stripe
         * Idempotency-Key is derived from it and the attempt number, so it is
         * the same on every retry and never collides with another app sharing
         * the same Stripe account.
         */
        chargeKey: text("charge_key").notNull(),
        amountMinorUnits: integer("amount_minor_units").notNull(),
        currency: text("currency").notNull(),
        /** 1 for the first try; raised only after Stripe declined (or canceled) the previous one. */
        attempt: integer("attempt").notNull(),
        /** When the current attempt was first sent: past ~23 hours Stripe has forgotten its key. */
        attemptStartedAt: timestamp("attempt_started_at", { withTimezone: true }).notNull(),
        /** The current attempt's PaymentIntent ("pi_..."); null until Stripe answered. */
        paymentIntentId: text("payment_intent_id"),
        /** Stripe's last reported status of that PaymentIntent. */
        status: text("status"),
        rowCreatedAt: timestamp("row_created_at", { withTimezone: true }).notNull().defaultNow(),
        rowUpdatedAt: timestamp("row_updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        uniqueIndex("server_charges_charge_key_unique").on(table.chargeKey),
        uniqueIndex("server_charges_payment_intent_id_unique").on(table.paymentIntentId),
    ],
)

export type ServerChargeRow = typeof serverChargesTable.$inferSelect
