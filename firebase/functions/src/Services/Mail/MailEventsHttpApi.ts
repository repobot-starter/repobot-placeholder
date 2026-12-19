import express, { type Request, type Response } from "express"
import {
    mailDeliveryService,
    mailEventSchema,
    mailEventsSecret,
    verifyMailEvent,
} from "./MailDeliveryEvents.js"

/**
 * The mail function, `mail__request__api` (docs/mail.md, "The app hears
 * about bounces"). The platform derives its URL from the deploy slug and
 * posts every mail event for this environment to POST /events, signed with
 * MAIL_EVENTS_SECRET:
 *
 *   X-Spaceboy-Mail-Event-Id, X-Spaceboy-Mail-Timestamp (unix seconds),
 *   X-Spaceboy-Mail-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>">
 *
 * A 2xx answer settles the event; anything else is retried with backoff and
 * dead-lettered after the platform's last attempt. So: 401 for a bad or
 * stale signature (never processed), 200 for a recorded, repeated or
 * ignored event, 500 when the app's handler threw (retried, handlers run
 * again), 503 while the secret is not staged, 501 for `mail.inbound` (no
 * inbound handler yet: the platform keeps it on its undelivered list).
 *
 * CloudFunctions/Mail.ts re-exports this; src/index.ts declares the function.
 */
export function buildMailExpressApp(): express.Express {
    const app = express()
    app.post("/events", express.raw({ type: "*/*", limit: "1mb" }), (request, response) => {
        void receiveEvent(request, response)
    })
    return app
}

async function receiveEvent(request: Request, response: Response): Promise<void> {
    const secret = mailEventsSecret()
    if (secret === undefined) {
        console.warn(
            "[Mail] a mail event arrived but MAIL_EVENTS_SECRET is not set; the platform will retry it.",
        )
        response.status(503).json({ error: "MAIL_EVENTS_SECRET is not set" })
        return
    }
    const body = rawBody(request)
    const verdict = verifyMailEvent({
        secret,
        timestampSeconds: request.header("x-spaceboy-mail-timestamp"),
        signature: request.header("x-spaceboy-mail-signature"),
        body,
    })
    if (verdict !== "ok") {
        console.warn(`[Mail] refused a mail event: ${verdict}`)
        response.status(401).json({ error: verdict })
        return
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(body)
    } catch {
        response.status(400).json({ error: "body is not JSON" })
        return
    }
    const event = mailEventSchema.safeParse(parsed)
    if (!event.success) {
        response.status(400).json({ error: "not a mail event" })
        return
    }
    try {
        const outcome = await mailDeliveryService.receive(event.data)
        response.status(outcome.status === "not_handled" ? 501 : 200).json(outcome)
    } catch (error) {
        console.error(
            `[Mail] handling mail event ${event.data.id} failed; the platform will deliver it again.`,
            error,
        )
        response.status(500).json({ error: "handler failed" })
    }
}

/**
 * The exact bytes the platform signed: request.rawBody (kept by the
 * functions framework, which parses JSON before any route runs), else the
 * Buffer express.raw leaves (tests, a plain server).
 */
function rawBody(request: Request & { rawBody?: unknown }): string {
    if (Buffer.isBuffer(request.rawBody)) {
        return request.rawBody.toString("utf8")
    }
    return Buffer.isBuffer(request.body) ? request.body.toString("utf8") : ""
}
