import { boolean, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * What the platform has reported about each message this app sent
 * (migration 20261217T120000, docs/mail.md "The app hears about bounces").
 * Defined here in the Mail service surface rather than in Data/, like
 * WorkerLeaseTable.ts: a project refreshed onto this kernel keeps its own
 * Data/, and the services must compile against it. Data/KernelTables/MailDelivery.ts
 * re-exports both tables for the drift check (a refreshed surface).
 */
export const mailDeliveriesTable = pgTable(
    "mail_deliveries",
    {
        /** The gateway's message id (`mmg_…`), the `id` sendTemplatedMailResult returned. */
        messageId: text("message_id").primaryKey(),
        /** The key the send went under; null for mail the app did not key. */
        idempotencyKey: text("idempotency_key"),
        /** sent, delivered, bounced, complained or failed (MailMessageDelivery words). */
        delivery: text("delivery").notNull(),
        /** The provider's detail for that state (a bounce's diagnostic), if any. */
        detail: text("detail"),
        /** The addresses a bounce or complaint names. */
        recipients: jsonb("recipients").$type<string[]>().notNull(),
        /** When the provider reported the state held now. */
        reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
        /** The platform event that set it. */
        eventId: text("event_id").notNull(),
        rowCreatedAt: timestamp("row_created_at", { withTimezone: true }).notNull().defaultNow(),
        rowUpdatedAt: timestamp("row_updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [index("mail_deliveries_idempotency_key_idx").on(table.idempotencyKey)],
)

/**
 * Every mail event the platform delivered, once (its id is the key): a
 * repeated delivery is recognised here and changes nothing.
 */
export const mailDeliveryEventsTable = pgTable("mail_delivery_events", {
    /** The platform's event id (X-Spaceboy-Mail-Event-Id; `id` in the body). */
    eventId: text("event_id").primaryKey(),
    messageId: text("message_id").notNull(),
    delivery: text("delivery").notNull(),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
    /** Whether this event moved the message's state (an older or weaker report does not). */
    changed: boolean("changed").notNull(),
    /** When the app's handlers finished with it; null until they have (a retry runs them again). */
    handledAt: timestamp("handled_at", { withTimezone: true }),
    rowCreatedAt: timestamp("row_created_at", { withTimezone: true }).notNull().defaultNow(),
})

export type MailDeliveryRow = typeof mailDeliveriesTable.$inferSelect
export type MailDeliveryEventRow = typeof mailDeliveryEventsTable.$inferSelect
