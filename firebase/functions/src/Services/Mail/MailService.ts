import { randomUUID } from "node:crypto"
import {
    deliveryOf,
    getMailWrapper,
    MailDelivery,
    MailGatewaySendError,
    MailGatewayUnconfirmedError,
    MailMessageDelivery,
    MailSendLookup,
    MailSendStatus,
    STOPPED_UNCONFIRMED_REASON,
} from "../../DependencyWrappers/MailWrapper/index.js"
import { suppressTestIdentityMail } from "../Identity/TestIdentityEmail.js"
import { deliveryRank, mailDeliveryService } from "./MailDeliveryEvents.js"
import type { MailDeliveryRow } from "./MailDeliveryTable.js"
import { mailQuotaService } from "./MailQuotaService.js"
import { IdentityMailTemplateKey, renderMailTemplate, SendableMailTemplateKey } from "./MailTemplates.js"

/**
 * The mail kernel: transactional email as template key + variables over the
 * shared MailWrapper transport. Domains compose this service (the payments
 * receipt is the exemplar) instead of touching SMTP or building HTML inline.
 *
 * Sandbox/deployed split follows the transport: under the emulator and in
 * tests the FakeMailWrapper records messages instead of delivering them; on a
 * deploy without the EMAIL capability (no SMTP_HOST) sends degrade to a log
 * line and report false, so mail stays best-effort and never fails the
 * calling flow.
 */
class MailService {
    /** True when messages will actually be delivered (or recorded by the fake). */
    isConfigured(): boolean {
        return getMailWrapper().isConfigured()
    }

    /**
     * Renders the template and sends it. Returns true when the message was
     * handed to the transport (or held by the gateway); false in degraded
     * mode (no delivery route), when the daily send quota is exhausted
     * (MailQuotaService, docs/mail.md), when the gateway refused it, and when
     * the gateway could not confirm it ("unconfirmed": it may have been
     * sent; use sendTemplatedMailOutcome with an idempotencyKey to tell).
     * Callers may ignore the answer: transactional mail is best-effort by
     * design.
     */
    async sendTemplatedMail(request: TemplatedMailRequest): Promise<boolean> {
        const outcome = await this.sendTemplatedMailOutcome(request)
        return outcome === "sent" || outcome === "held"
    }

    /**
     * What happened to one templated mail:
     * - "sent": handed over for delivery.
     * - "held": the gateway accepted it and did not deliver it (the
     *   environment's mail is held). Never record it as delivered.
     * - "not_sent": not sent (degraded mode, quota, test persona, or a
     *   gateway refusal; the reason is in the log).
     * - "unconfirmed": the gateway's answer was lost and one status lookup
     *   did not settle it. It may have been sent. Reconcile it later with
     *   sendStatus(key), or repeat the send with the SAME key (the gateway
     *   never sends one key twice). See TemplatedMailRequest.idempotencyKey
     *   for when a new key is right.
     */
    async sendTemplatedMailOutcome(request: TemplatedMailRequest): Promise<MailSendOutcome> {
        return (await this.sendTemplatedMailResult(request)).outcome
    }

    /**
     * sendTemplatedMailOutcome, and which message it was: `idempotencyKey`
     * (the request's, or one made here; keep it to settle an "unconfirmed"
     * outcome) and `id`, the gateway's message id (null when not sent, on
     * an unconfirmed send, or on SMTP). Look either up later with
     * status(idOrKey) to learn whether it was delivered or bounced.
     * `reason` is the gateway's reason for a refusal (or `degraded`,
     * `quota`, `test_identity`).
     */
    async sendTemplatedMailResult(request: TemplatedMailRequest): Promise<MailSendResult> {
        const idempotencyKey = request.idempotencyKey ?? `kernel:${randomUUID()}`
        const result = (
            outcome: MailSendOutcome,
            id: string | null = null,
            reason: string | null = null,
        ): MailSendResult => ({
            outcome,
            id,
            idempotencyKey,
            reason,
        })
        // Test personas (development test sessions) never receive mail: a
        // persona's receipt or invite is dropped and logged, not sent.
        if (suppressTestIdentityMail(request.toEmail, "MailService")) {
            return result("not_sent", null, "test_identity")
        }
        const rendered = renderMailTemplate(request.templateKey, request.variables)
        const wrapper = getMailWrapper()
        if (!wrapper.isConfigured()) {
            console.info(
                `[Mail] degraded mode, not sent: template=${request.templateKey} ` +
                    `to=${request.toEmail} subject="${rendered.subject}"`,
            )
            return result("not_sent", null, "degraded")
        }
        // Quota exhaustion degrades exactly like a missing transport; the
        // warning logs once per day inside the quota service, not per send.
        // The gateway transport skips the kernel's own quota: the platform
        // counts and caps there.
        if (wrapper.transport !== "gateway" && !(await mailQuotaService.tryReserveSend("template"))) {
            return result("not_sent", null, "quota")
        }
        const message = { toEmail: request.toEmail, ...rendered, idempotencyKey }
        let delivery: MailDelivery | void
        let id: string | null = null
        try {
            if (wrapper.sendMailWithReceipt !== undefined) {
                const receipt = await wrapper.sendMailWithReceipt(message)
                delivery = receipt.delivery
                id = receipt.id
            } else {
                delivery = await wrapper.sendMail(message)
            }
        } catch (error) {
            // Not a refusal: it may have been sent. Checked before the
            // refusal below (it is a MailGatewaySendError subclass).
            if (error instanceof MailGatewayUnconfirmedError) {
                console.warn(
                    `[Mail] unconfirmed (may have been sent): template=${request.templateKey} ` +
                        `idempotencyKey=${error.idempotencyKey}`,
                )
                return result("unconfirmed")
            }
            // A gateway refusal (cap, suppression, policy) degrades like a
            // spent quota: transactional mail stays best-effort.
            if (error instanceof MailGatewaySendError) {
                const detail = error.detail !== "" ? ` detail="${error.detail}"` : ""
                // No sender is a setup fact (the same for every send until
                // fixed), so it is an error naming what to run, not a warning.
                if (SENDER_SETUP_REASONS.has(error.reason)) {
                    console.error(
                        `[Mail] not sent by the mail gateway: template=${request.templateKey} reason=${error.reason}.` +
                            ` ${SENDER_SETUP_HINT}${detail}`,
                    )
                    return result("not_sent", null, error.reason)
                }
                console.warn(
                    `[Mail] not sent by the mail gateway: template=${request.templateKey} reason=${error.reason}${detail}`,
                )
                return result("not_sent", null, error.reason)
            }
            throw error
        }
        if (delivery === "held") {
            console.info(`[Mail] held by the mail gateway: template=${request.templateKey}`)
            return result("held", id)
        }
        return result("sent", id)
    }

    /**
     * Where an earlier send stands, by the idempotency key it was sent
     * with: how an app reconciles an "unconfirmed" outcome later. Undefined
     * when the transport cannot say (SMTP). Read-only; never sends.
     */
    async sendStatus(lookup: string | MailSendLookup): Promise<MailSendStatus | undefined> {
        const wrapper = getMailWrapper()
        return wrapper.sendStatus === undefined ? undefined : await wrapper.sendStatus(lookup)
    }

    /**
     * What became of one message, by the gateway's message id (`mmg_…`, the
     * `id` from sendTemplatedMailResult) or the idempotency key it went
     * under: queued, sent, delivered, bounced, complained, suppressed (or
     * held, refused, failed, unknown). A bounce usually shows within
     * seconds of the send, so a page can ask while the person is still on
     * it. Undefined when the transport cannot say (SMTP). Read-only; throws
     * MailGatewaySendError when the gateway cannot be asked.
     *
     * The platform's signed mail.delivery events (mail__request__api) are
     * recorded here too: a bounce or complaint already reported answers
     * without asking the gateway, and a recorded state that is further along
     * than the gateway's answer wins (deliveryRank).
     */
    async status(idOrKey: string | MailSendLookup): Promise<MailMessageStatus | undefined> {
        const lookup: MailSendLookup =
            typeof idOrKey !== "string"
                ? idOrKey
                : GATEWAY_MESSAGE_ID.test(idOrKey)
                  ? { id: idOrKey }
                  : { idempotencyKey: idOrKey }
        // A project whose mail_deliveries migration has not run yet (its
        // migrations surface still merging) answers from the gateway.
        const recorded = await mailDeliveryService.find(lookup).catch((error: unknown) => {
            warnRecordedStatusUnavailable(error)
            return undefined
        })
        if (recorded !== undefined && FINAL_DELIVERIES.has(recorded.delivery as MailMessageDelivery)) {
            return messageStatusOf(recordedSendStatus(recorded))
        }
        let status: MailSendStatus | undefined
        try {
            status = await this.sendStatus(lookup)
        } catch (error) {
            if (recorded !== undefined) {
                return messageStatusOf(recordedSendStatus(recorded))
            }
            throw error
        }
        if (
            recorded !== undefined &&
            (status === undefined ||
                deliveryRank(recorded.delivery as MailMessageDelivery) > deliveryRank(deliveryOf(status)))
        ) {
            return messageStatusOf(recordedSendStatus(recorded))
        }
        return status === undefined ? undefined : messageStatusOf(status)
    }

    /**
     * Settles a send stored as "unconfirmed" (or checks any keyed send): one
     * status lookup by its key, answered in sendTemplatedMailOutcome's
     * terms. Read-only; it never sends. Check `retryWithSameKey` first (then
     * repeat the same message under the same key: the gateway sends one key
     * once, and the repeat finishes a stalled hand-over); otherwise store
     * `outcome`, and stop reconciling when `final`. Pass `sentAt` (when the
     * first send was made): an `unknown` key is retried only between
     * RECONCILE_MIN_AGE_MS and `giveUpAfterMs` (default and at most 23 h),
     * and past that is given up as "not_sent". Never throws for a lookup
     * that fails: that is "unconfirmed", ask later.
     */
    async reconcileSend(
        idempotencyKey: string,
        options: MailReconcileOptions = {},
    ): Promise<MailReconcileResult> {
        let status: MailSendStatus | undefined
        try {
            status = await this.sendStatus(idempotencyKey)
        } catch (error) {
            console.warn(
                `[Mail] reconcile: status lookup failed, still unconfirmed: idempotencyKey=${idempotencyKey} ` +
                    `detail=${error instanceof Error ? error.message : String(error)}`,
            )
            return { outcome: "unconfirmed", retryWithSameKey: false, final: false, status: null }
        }
        return reconcileFromStatus(status ?? null, options)
    }
}

export interface MailReconcileOptions {
    /** When the first send under this key was made. Without it, an `unknown` key is never retried. */
    sentAt?: Date
    /** Give up on an `unknown` key after this long (ms); default and maximum 23 h. */
    giveUpAfterMs?: number
    /** For tests: the current time. */
    now?: Date
}

/** What reconcileSend answers (see there). */
export interface MailReconcileResult {
    outcome: MailSendOutcome
    /** Repeat the same message under the same key now (inside the gateway's 23-hour window). Check this first. */
    retryWithSameKey: boolean
    /** Nothing will change any more: stop reconciling this key. */
    final: boolean
    /** The gateway's answer; null when the lookup failed or the transport has none (SMTP). */
    status: MailSendStatus | null
}

/** The gateway's reason on an "accepted" send whose hand-over was interrupted (platform MailGatewayService). */
export const HANDOVER_INTERRUPTED_REASON = "handover_interrupted"
/** The gateway's reason on an "accepted" send past the provider window: may have gone; final. */
export const HANDOVER_EXPIRED_REASON = "handover_expired"
/** An `unknown` key younger than this may still be on its way to the gateway (a cold start): ask later. */
export const RECONCILE_MIN_AGE_MS = 2 * 60_000
/** The gateway's resume window (the provider's key lasts 24 h). */
export const RECONCILE_MAX_AGE_MS = 23 * 60 * 60_000

/**
 * A send status in sendTemplatedMailOutcome's terms (pure):
 * - delivered → "sent"; held → "held" (final).
 * - refused → "not_sent", final for its key (a deliberate resend takes a new key).
 * - held / refused with reason stopped_unconfirmed → "unconfirmed", final:
 *   an earlier hand-over may have gone, then it was stopped.
 * - failed (the provider rejected it) → "not_sent"; a same-key repeat retries it.
 * - accepted → "unconfirmed", ask later; with handover_interrupted a same-key
 *   repeat finishes it; with handover_expired it is final (may have gone).
 * - unknown → "unconfirmed": not at the gateway (yet). Retried with the same
 *   key only between RECONCILE_MIN_AGE_MS and giveUpAfterMs after `sentAt`;
 *   past that, "not_sent" (final).
 * - no status (lookup failed, SMTP) → "unconfirmed", ask later.
 * No repeat is advised once `sentAt` is past the 23-hour window.
 */
export function reconcileFromStatus(
    status: MailSendStatus | null,
    options: MailReconcileOptions = {},
): MailReconcileResult {
    const now = (options.now ?? new Date()).getTime()
    const age = options.sentAt === undefined ? undefined : now - options.sentAt.getTime()
    const giveUpAfter = Math.min(options.giveUpAfterMs ?? RECONCILE_MAX_AGE_MS, RECONCILE_MAX_AGE_MS)
    const insideWindow = age === undefined || age < RECONCILE_MAX_AGE_MS
    const stoppedUnconfirmed = status?.reason === STOPPED_UNCONFIRMED_REASON
    switch (status?.status) {
        case "delivered":
            return { outcome: "sent", retryWithSameKey: false, final: true, status }
        case "held":
            return stoppedUnconfirmed
                ? { outcome: "unconfirmed", retryWithSameKey: false, final: true, status }
                : { outcome: "held", retryWithSameKey: false, final: true, status }
        case "refused":
            return stoppedUnconfirmed
                ? { outcome: "unconfirmed", retryWithSameKey: false, final: true, status }
                : { outcome: "not_sent", retryWithSameKey: false, final: true, status }
        case "failed":
            return { outcome: "not_sent", retryWithSameKey: insideWindow, final: !insideWindow, status }
        case "accepted":
            if (status.reason === HANDOVER_EXPIRED_REASON) {
                return { outcome: "unconfirmed", retryWithSameKey: false, final: true, status }
            }
            return {
                outcome: "unconfirmed",
                retryWithSameKey: status.reason === HANDOVER_INTERRUPTED_REASON && insideWindow,
                final: false,
                status,
            }
        case "unknown":
            if (age === undefined || age < RECONCILE_MIN_AGE_MS) {
                return { outcome: "unconfirmed", retryWithSameKey: false, final: false, status }
            }
            if (age >= giveUpAfter) {
                return { outcome: "not_sent", retryWithSameKey: false, final: true, status }
            }
            return { outcome: "unconfirmed", retryWithSameKey: true, final: false, status }
        default:
            return { outcome: "unconfirmed", retryWithSameKey: false, final: false, status: status ?? null }
    }
}

export interface TemplatedMailRequest {
    toEmail: string
    templateKey: SendableMailTemplateKey | IdentityMailTemplateKey
    variables: Record<string, string>
    /**
     * Names ONE logical email attempt (gateway transport); store it with the
     * record the mail is about so an "unconfirmed" outcome can be settled
     * later (sendStatus) or retried with the same key, which the gateway
     * never sends twice. Same key only to settle or retry an unconfirmed or
     * failed send within the gateway's 23-hour resume window; a "held" or
     * refused ("not_sent") answer is final for its key. A deliberate resend
     * (operator resend, next day's retry after a cap, changed content) takes
     * a NEW key, e.g. `order:<id>:ready:2`. Keys are unique per environment
     * for the project's life: a key built only from database ids can
     * collide after a development database reset, so add a part that does
     * not repeat (a stored random suffix or the record's creation time).
     */
    idempotencyKey?: string
}

/** Gateway refusals that mean this environment has no sender it may use. */
const SENDER_SETUP_REASONS = new Set(["no_sender_domain", "from_not_allowed"])

/** What the log says to do about them (docs/mail.md, "The sender"). */
export const SENDER_SETUP_HINT =
    "This environment has no mail domain it may send from (or MAIL_FROM is not on one), so no templated mail (receipts, welcome) goes out. " +
    "Add one (needs a paid plan or a published project): `spaceboy mail domains add <domain>`, " +
    "then for development `spaceboy mail domains bind <domain> --target development`. " +
    "Mail then goes from hello@<domain>, or from MAIL_FROM when set. Each refusal is in `spaceboy mail log`."

/** What sendTemplatedMailOutcome reports (see there). */
export type MailSendOutcome = "sent" | "held" | "not_sent" | "unconfirmed"

/** What sendTemplatedMailResult reports (see there). */
export interface MailSendResult {
    outcome: MailSendOutcome
    /** The gateway's message id; null when it was not accepted, is unconfirmed, or the transport has none. */
    id: string | null
    /** The key it went under: keep it to settle an "unconfirmed" outcome (reconcileSend, status). */
    idempotencyKey: string
    /** Why it was not sent (the gateway's reason, or degraded / quota / test_identity); null otherwise. */
    reason: string | null
}

/** What status(idOrKey) reports (see there). */
export interface MailMessageStatus {
    delivery: MailMessageDelivery
    /** Nothing will change any more (bounced, complained, suppressed, refused, held). */
    final: boolean
    id: string | null
    idempotencyKey: string | null
    reason: string | null
    message: string | null
    /** The gateway's full answer. */
    status: MailSendStatus
}

let warnedRecordedStatusUnavailable = false
function warnRecordedStatusUnavailable(error: unknown): void {
    if (!warnedRecordedStatusUnavailable) {
        warnedRecordedStatusUnavailable = true
        console.warn("[Mail] recorded mail events cannot be read; status() asks the gateway only.", error)
    }
}

/** A gateway answer in status() terms. */
function messageStatusOf(status: MailSendStatus): MailMessageStatus {
    const delivery = deliveryOf(status)
    return {
        delivery,
        final: FINAL_DELIVERIES.has(delivery) && status.reason !== STOPPED_UNCONFIRMED_REASON,
        id: status.id,
        idempotencyKey: status.idempotencyKey,
        reason: status.reason,
        message: status.message,
        status,
    }
}

/**
 * A state recorded from the platform's mail events, in the gateway's own
 * terms (a bounce is "delivered" to the provider with state "bounced", as
 * GET /sends answers it), so deliveryOf reads it back unchanged.
 */
function recordedSendStatus(row: MailDeliveryRow): MailSendStatus {
    const delivery = row.delivery as MailMessageDelivery
    const status: MailSendStatus["status"] =
        delivery === "failed" ? "failed" : delivery === "suppressed" ? "refused" : "delivered"
    return {
        status,
        delivery,
        id: row.messageId,
        idempotencyKey: row.idempotencyKey,
        state: delivery,
        reason: delivery === "suppressed" ? "recipient_suppressed" : null,
        message: row.detail,
    }
}

/** The gateway's message ids (`mmg_` + letters and digits); anything else is read as an idempotency key. */
const GATEWAY_MESSAGE_ID = /^mmg_[A-Za-z0-9]+$/
const FINAL_DELIVERIES: ReadonlySet<MailMessageDelivery> = new Set([
    "bounced",
    "complained",
    "suppressed",
    "refused",
    "held",
])

export const mailService = new MailService()
