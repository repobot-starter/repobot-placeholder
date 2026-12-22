import { createHmac, timingSafeEqual } from "node:crypto"
import { desc, eq, lt } from "drizzle-orm"
import { z } from "zod"
import { mailDb } from "../../Data/MailDatabase.js"
import type { MailMessageDelivery } from "../../DependencyWrappers/MailWrapper/index.js"
import { appMailDeliveryHandlers } from "./AppMailDeliveryHandlers.js"
import { MailDeliveryRow, mailDeliveriesTable, mailDeliveryEventsTable } from "./MailDeliveryTable.js"

/**
 * The receiving half of mail status (docs/mail.md, "The app hears about
 * bounces"): the platform posts a signed `mail.delivery` event to this
 * environment's `mail__request__api` POST /events each time the provider
 * reports on a message the app sent. The event is verified, recorded once
 * per message (mailService.status() reads it), and handed to the app's
 * handlers (onMailDelivery, Services/Mail/AppMailDeliveryHandlers.ts).
 */

/** Events older (or newer) than this are refused: a captured request cannot be replayed later. */
export const MAIL_EVENT_TOLERANCE_SECONDS = 300

/**
 * The platform's signature over one event body: `v1=` + the hex HMAC-SHA256
 * of "<timestamp>.<body>" under the environment's MAIL_EVENTS_SECRET (the
 * platform's signMailEvent, MailToken.ts). Exported for tests.
 */
export function signMailEvent(secret: string, timestampSeconds: string, body: string): string {
    return `v1=${createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex")}`
}

export type MailEventVerdict = "ok" | "unsigned" | "bad_signature" | "expired"

/**
 * Checks one delivery: the timestamp inside the replay window, then the
 * signature, compared in constant time. The header may list several
 * signatures (comma separated); any one matching is enough.
 */
export function verifyMailEvent(request: {
    secret: string
    timestampSeconds: string | undefined
    signature: string | undefined
    body: string
    now?: Date
}): MailEventVerdict {
    const { secret, timestampSeconds, signature, body } = request
    if (!timestampSeconds || !signature || !/^\d{1,12}$/.test(timestampSeconds)) {
        return "unsigned"
    }
    const now = (request.now ?? new Date()).getTime() / 1000
    if (Math.abs(now - Number(timestampSeconds)) > MAIL_EVENT_TOLERANCE_SECONDS) {
        return "expired"
    }
    // Hashing both sides first gives equal lengths, so timingSafeEqual
    // never throws and the comparison leaks nothing about the length.
    const expected = digest(signMailEvent(secret, timestampSeconds, body))
    let matched = false
    for (const given of signature.split(",")) {
        matched = timingSafeEqual(digest(given.trim()), expected) || matched
    }
    return matched ? "ok" : "bad_signature"
}

function digest(value: string): Buffer {
    return createHmac("sha256", "mail-event-compare").update(value).digest()
}

/** The signing secret the platform staged for this environment; undefined when unset. */
export function mailEventsSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const secret = (env.MAIL_EVENTS_SECRET ?? "").trim()
    return secret === "" ? undefined : secret
}

/** One event as the platform sends it. Only what is read here is checked; the rest passes through. */
export const mailEventSchema = z
    .object({
        id: z.string().min(1).max(200),
        type: z.string(),
        createdAt: z.string().optional(),
        message: z
            .object({
                id: z.string().min(1).max(200),
                idempotencyKey: z.string().max(500).nullish(),
                to: z.array(z.string()).nullish(),
                tags: z.unknown().optional(),
            })
            .passthrough()
            .optional(),
        delivery: z
            .object({
                state: z.string(),
                detail: z.string().nullish(),
                at: z.string().nullish(),
                recipients: z.array(z.string()).nullish(),
            })
            .passthrough()
            .optional(),
    })
    .passthrough()

export type MailEvent = z.infer<typeof mailEventSchema>

/** The provider's report (the platform's message states, lower-cased) in status() words. */
const DELIVERY_BY_STATE: Record<string, MailMessageDelivery> = {
    sent: "sent",
    // Delayed: handed over, the receiving server has not taken it yet.
    delayed: "sent",
    delivered: "delivered",
    bounced: "bounced",
    complained: "complained",
    // The platform reports a provider-side suppression as failed too.
    failed: "failed",
}

/**
 * How far along a message is. Events can arrive out of order (retries,
 * concurrent deliveries): a report replaces the recorded one only when it
 * ranks higher, or ranks the same, says something else and is newer. So a
 * late "delivered" never hides a bounce, and a bounce is never undone. A
 * provider "failed" ranks below "delivered", as on the platform (a later
 * delivery report moves the message on).
 */
export function deliveryRank(delivery: MailMessageDelivery): number {
    switch (delivery) {
        case "unknown":
            return -1
        case "queued":
            return 0
        case "sent":
            return 1
        case "failed":
        case "held":
        case "refused":
        case "suppressed":
            return 2
        case "delivered":
            return 3
        case "bounced":
            return 4
        case "complained":
            return 5
    }
}

/** What an app's handler hears: one message's state, after it changed. */
export interface MailDeliveryUpdate {
    /** The gateway's message id (`mmg_…`), as sendTemplatedMailResult returned it. */
    messageId: string
    /** The key the send went under, when it had one. */
    idempotencyKey: string | null
    /** Where the message stands now: sent, delivered, bounced, complained, failed or suppressed. */
    delivery: MailMessageDelivery
    /** The provider's detail (a bounce's diagnostic), if any. */
    detail: string | null
    /** The addresses a bounce or complaint names (empty for a temporary bounce). */
    recipients: string[]
    /** Everyone the message was addressed to. */
    to: string[]
    /** When the provider reported it (ISO 8601). */
    reportedAt: string
    /** The platform event behind it (the same on a repeated delivery). */
    eventId: string
}

export type MailDeliveryHandler = (update: MailDeliveryUpdate) => void | Promise<void>

/**
 * What to tell the person who typed the address, when the mail did not
 * reach it; undefined when there is nothing to say (sent, delivered, …).
 * A starting point: say it in the app's own words if you like.
 */
export function mailProblemNotice(delivery: MailMessageDelivery): string | undefined {
    switch (delivery) {
        case "bounced":
        case "suppressed":
        case "failed":
            return "We couldn't reach that address. Check it for typos, or use another one."
        case "complained":
            return "That address marked our email as spam, so we won't email it again."
        default:
            return undefined
    }
}

const registeredHandlers: MailDeliveryHandler[] = []

/**
 * Runs `handler` each time a message the app sent changes state (delivered,
 * bounced, complained, …). Returns a function that removes it. Handlers run
 * after the state is recorded; one that throws makes the platform deliver
 * the event again, and every handler then runs again, so keep them
 * idempotent (key your writes on `messageId` or `eventId`). A repeated or
 * out-of-date event runs nothing; a second recipient's bounce of the same
 * message runs them again with both addresses in `recipients`. The platform
 * waits 5 seconds for the answer: keep handlers well under that (enqueue
 * slow work), or it counts a failure and delivers the event again.
 *
 * Register app handlers in Services/Mail/AppMailDeliveryHandlers.ts (loaded
 * by the mail function); onMailDelivery is the same hook, for code and tests
 * that register at run time.
 */
export function onMailDelivery(handler: MailDeliveryHandler): () => void {
    registeredHandlers.push(handler)
    return () => {
        const at = registeredHandlers.indexOf(handler)
        if (at >= 0) registeredHandlers.splice(at, 1)
    }
}

export type MailEventOutcome =
    | { status: "recorded"; changed: boolean; delivery: MailMessageDelivery }
    | { status: "duplicate" }
    | { status: "ignored"; reason: string }
    | { status: "not_handled"; reason: string }

class MailDeliveryService {
    /**
     * Records one verified event and runs the handlers when it moved the
     * message's state. Idempotent per event id; order-independent per
     * message (deliveryRank). Throws when a handler throws (the event stays
     * unhandled, so the platform's retry runs the handlers again).
     */
    async receive(event: MailEvent, now: Date = new Date()): Promise<MailEventOutcome> {
        if (event.type !== "mail.delivery") {
            // Not acknowledged (the HTTP layer answers 501): the platform
            // keeps a mail.inbound message on its undelivered list until the
            // app has a handler for it.
            return { status: "not_handled", reason: `no handler for ${event.type}` }
        }
        const message = event.message
        const delivery = DELIVERY_BY_STATE[(event.delivery?.state ?? "").toLowerCase()]
        if (message === undefined || delivery === undefined) {
            console.warn(
                `[Mail] mail event ${event.id}: unknown delivery state "${event.delivery?.state ?? "none"}", acknowledged and not recorded.`,
            )
            return { status: "ignored", reason: `unknown delivery state: ${event.delivery?.state ?? "none"}` }
        }
        const reportedAt = parseInstant(event.delivery?.at) ?? parseInstant(event.createdAt) ?? now
        const report = {
            messageId: message.id,
            idempotencyKey: message.idempotencyKey ?? null,
            delivery,
            detail: event.delivery?.detail ?? null,
            recipients: event.delivery?.recipients ?? [],
            reportedAt,
            eventId: event.id,
        }
        const recorded = await mailDb.transaction(async (tx) => {
            const [inserted] = await tx
                .insert(mailDeliveryEventsTable)
                .values({ eventId: event.id, messageId: message.id, delivery, reportedAt, changed: false })
                .onConflictDoNothing()
                .returning()
            if (inserted === undefined) {
                const [seen] = await tx
                    .select()
                    .from(mailDeliveryEventsTable)
                    .where(eq(mailDeliveryEventsTable.eventId, event.id))
                    .for("update")
                return seen === undefined || seen.handledAt !== null
                    ? { duplicate: true as const }
                    : { duplicate: false as const, changed: seen.changed, retried: true }
            }
            const [created] = await tx
                .insert(mailDeliveriesTable)
                .values(report)
                .onConflictDoNothing()
                .returning()
            let changed = created !== undefined
            if (!changed) {
                const [current] = await tx
                    .select()
                    .from(mailDeliveriesTable)
                    .where(eq(mailDeliveriesTable.messageId, message.id))
                    .for("update")
                const grown =
                    current !== undefined && current.delivery === report.delivery
                        ? [...new Set([...current.recipients, ...report.recipients])]
                        : undefined
                if (
                    current !== undefined &&
                    grown !== undefined &&
                    grown.length > current.recipients.length
                ) {
                    // Another recipient of the same message reported the same
                    // state (each bounce names only its own addresses).
                    await tx
                        .update(mailDeliveriesTable)
                        .set({ recipients: grown, eventId: event.id, rowUpdatedAt: now })
                        .where(eq(mailDeliveriesTable.messageId, message.id))
                    changed = true
                } else if (current !== undefined && replaces(report, current)) {
                    await tx
                        .update(mailDeliveriesTable)
                        .set({
                            ...report,
                            idempotencyKey: report.idempotencyKey ?? current.idempotencyKey,
                            rowUpdatedAt: now,
                        })
                        .where(eq(mailDeliveriesTable.messageId, message.id))
                    changed = true
                }
            }
            await tx
                .update(mailDeliveryEventsTable)
                .set({ changed, handledAt: changed ? null : now })
                .where(eq(mailDeliveryEventsTable.eventId, event.id))
            return { duplicate: false as const, changed, retried: false }
        })
        if (recorded.duplicate) {
            return { status: "duplicate" }
        }
        if (recorded.changed) {
            const current = await this.find({ id: message.id })
            const update: MailDeliveryUpdate = {
                messageId: message.id,
                idempotencyKey: current?.idempotencyKey ?? report.idempotencyKey,
                delivery: (current?.delivery as MailMessageDelivery | undefined) ?? delivery,
                detail: current?.detail ?? report.detail,
                recipients: current?.recipients ?? report.recipients,
                to: message.to ?? [],
                reportedAt: (current?.reportedAt ?? reportedAt).toISOString(),
                eventId: event.id,
            }
            for (const handler of [...appMailDeliveryHandlers, ...registeredHandlers]) {
                await handler(update)
            }
            await mailDb
                .update(mailDeliveryEventsTable)
                .set({ handledAt: new Date() })
                .where(eq(mailDeliveryEventsTable.eventId, event.id))
        } else if (recorded.retried) {
            // An unchanged event that was left unhandled cannot happen; settle it anyway.
            await mailDb
                .update(mailDeliveryEventsTable)
                .set({ handledAt: new Date() })
                .where(eq(mailDeliveryEventsTable.eventId, event.id))
        }
        if (Math.random() < 0.01) {
            await this.pruneHandledEvents(now)
        }
        return { status: "recorded", changed: recorded.changed, delivery }
    }

    /**
     * Forgets handled events older than 30 days: the platform stops
     * delivering an event after a day, so their ids no longer need
     * remembering. The per-message state (mail_deliveries) stays.
     */
    async pruneHandledEvents(now: Date = new Date()): Promise<void> {
        await mailDb
            .delete(mailDeliveryEventsTable)
            .where(lt(mailDeliveryEventsTable.handledAt, new Date(now.getTime() - 30 * 24 * 3600 * 1000)))
    }

    /** The recorded state of one message, by the gateway's message id or the send's idempotency key. */
    async find(lookup: { id: string } | { idempotencyKey: string }): Promise<MailDeliveryRow | undefined> {
        const [row] = await mailDb
            .select()
            .from(mailDeliveriesTable)
            .where(
                "id" in lookup
                    ? eq(mailDeliveriesTable.messageId, lookup.id)
                    : eq(mailDeliveriesTable.idempotencyKey, lookup.idempotencyKey),
            )
            .orderBy(desc(mailDeliveriesTable.rowUpdatedAt))
            .limit(1)
        return row
    }
}

/** Whether a new report replaces the recorded one (see deliveryRank). */
function replaces(
    report: { delivery: MailMessageDelivery; reportedAt: Date },
    current: Pick<MailDeliveryRow, "delivery" | "reportedAt">,
): boolean {
    const rank = deliveryRank(report.delivery)
    const currentRank = deliveryRank(current.delivery as MailMessageDelivery)
    return (
        rank > currentRank ||
        (rank === currentRank &&
            report.delivery !== current.delivery &&
            report.reportedAt.getTime() > current.reportedAt.getTime())
    )
}

function parseInstant(value: string | null | undefined): Date | undefined {
    if (typeof value !== "string") {
        return undefined
    }
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

export const mailDeliveryService = new MailDeliveryService()
