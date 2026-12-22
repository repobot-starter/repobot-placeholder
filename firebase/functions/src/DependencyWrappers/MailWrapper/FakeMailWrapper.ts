import { suppressTestIdentityMail } from "../../Services/Identity/TestIdentityEmail.js"
import { randomUUID } from "node:crypto"
import {
    MailDelivery,
    MailMessageDelivery,
    MailSendLookup,
    MailSendReceipt,
    MailSendStatus,
    MailWrapper,
    SendMailRequest,
} from "./MailWrapper.js"

/**
 * In-memory mail sender for the emulator and tests. Messages are recorded
 * (and logged under the emulator so the sign-in code is visible in the
 * console) instead of delivered.
 */
export class FakeMailWrapper implements MailWrapper {
    readonly transport = "fake" as const
    readonly sentMessages: SendMailRequest[] = []

    isConfigured(): boolean {
        return true
    }

    /**
     * Repeats of an idempotency key, as the gateway sees them: `sameContent`
     * is a replay (answered with the first outcome), otherwise the gateway's
     * 409 idempotency_key_reused, which the gateway transport answers with
     * the first send's outcome too. Nothing is recorded twice either way.
     */
    readonly repeatedKeys: Array<{ idempotencyKey: string; sameContent: boolean }> = []

    /** The gateway-style id (`mmg_…`) and key of each recorded message (a test may clear sentMessages). */
    private readonly recorded = new WeakMap<SendMailRequest, { id: string; idempotencyKey: string }>()
    private sends = 0
    /** What tests made of a message since (setDelivery), by message id. */
    private readonly deliveries = new Map<string, MailMessageDelivery>()

    async sendMail(request: SendMailRequest): Promise<MailDelivery | void> {
        if (suppressTestIdentityMail(request.toEmail, "FakeMailWrapper")) {
            return
        }
        return (await this.sendMailWithReceipt(request)).delivery
    }

    /** sendMail with the message id and key, like the gateway transport. */
    async sendMailWithReceipt(request: SendMailRequest): Promise<MailSendReceipt> {
        const idempotencyKey = request.idempotencyKey ?? `kernel:${randomUUID()}`
        // Like the gateway: a key it has seen is answered, not sent again.
        const first = request.idempotencyKey === undefined ? undefined : this.find({ idempotencyKey })
        if (first !== undefined) {
            this.repeatedKeys.push({
                idempotencyKey,
                sameContent: contentOf(first.message) === contentOf(request),
            })
            return { delivery: "delivered", id: first.id, idempotencyKey }
        }
        this.sends += 1
        const id = `mmg_fake${this.sends}`
        this.sentMessages.push(request)
        this.recorded.set(request, { id, idempotencyKey })
        if (process.env.NODE_ENV !== "test") {
            console.info(`[FakeMail] to=${request.toEmail} subject="${request.subject}"`)
        }
        return { delivery: "delivered", id, idempotencyKey }
    }

    /** Like the gateway's lookup, by key or `{ id }`: sent (or what setDelivery made it), else unknown. */
    async sendStatus(lookup: string | MailSendLookup): Promise<MailSendStatus> {
        const by: MailSendLookup = typeof lookup === "string" ? { idempotencyKey: lookup } : lookup
        const found = this.find(by)
        if (found === undefined) {
            return {
                status: "unknown",
                delivery: "unknown",
                id: "id" in by ? by.id : null,
                idempotencyKey: "idempotencyKey" in by ? by.idempotencyKey : null,
                state: null,
                reason: null,
                message: null,
            }
        }
        const delivery = this.deliveries.get(found.id) ?? "sent"
        const refused = delivery === "suppressed"
        return {
            status: refused ? "refused" : "delivered",
            delivery,
            id: found.id,
            idempotencyKey: found.idempotencyKey,
            state: refused ? "refused" : delivery,
            reason: refused ? "recipient_suppressed" : null,
            message: null,
        }
    }

    /**
     * Test helper: what the provider later reported for a recorded message
     * (by message id or idempotency key), e.g. "bounced" or "complained".
     */
    setDelivery(
        idOrKey: string,
        delivery: "sent" | "delivered" | "bounced" | "complained" | "suppressed",
    ): void {
        const found = this.find({ id: idOrKey }) ?? this.find({ idempotencyKey: idOrKey })
        if (found === undefined) {
            throw new Error(`FakeMailWrapper: no recorded message ${idOrKey}`)
        }
        this.deliveries.set(found.id, delivery)
    }

    private find(
        by: MailSendLookup,
    ): { message: SendMailRequest; id: string; idempotencyKey: string } | undefined {
        for (const message of this.sentMessages) {
            const meta = this.recorded.get(message)
            if (
                meta !== undefined &&
                ("id" in by ? meta.id === by.id : meta.idempotencyKey === by.idempotencyKey)
            ) {
                return { message, ...meta }
            }
        }
        return undefined
    }

    /** Test helper: the most recent message sent to an address. */
    lastMessageTo(email: string): SendMailRequest | undefined {
        for (let index = this.sentMessages.length - 1; index >= 0; index -= 1) {
            if (this.sentMessages[index].toEmail === email) {
                return this.sentMessages[index]
            }
        }
        return undefined
    }
}

/** What the gateway compares for a repeated key: the message itself. */
function contentOf(request: SendMailRequest): string {
    return JSON.stringify([
        request.toEmail,
        request.subject,
        request.html,
        request.text ?? null,
        request.headers ?? null,
    ])
}
