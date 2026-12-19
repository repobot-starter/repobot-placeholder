import { RpcError } from "../../Utils/RpcError.js"
import {
    CreateStripeBillingPortalSessionRequest,
    CreateStripeCheckoutSessionRequest,
    CreateStripePaymentIntentRequest,
    ExpireStripeCheckoutSessionResult,
    StripeBillingPortalSession,
    StripeCheckoutSession,
    StripePaymentIntent,
    StripeSubscription,
    StripeWrapper,
} from "./StripeWrapper.js"

const STRIPE_API_BASE = "https://api.stripe.com/v1"

interface StripeSessionResponse {
    id: string
    url: string | null
    /** Stripe's session lifecycle: "open", "complete" or "expired". */
    status?: string
    payment_status: string
    customer_details?: { email?: string | null } | null
    // Expanded objects come back as objects; unexpanded as id strings.
    subscription?: string | { id: string } | null
    customer?: string | { id: string } | null
}

interface StripeSubscriptionResponse {
    id: string
    status: string
    current_period_end?: number | null
    customer?: string | { id: string } | null
}

interface StripePortalSessionResponse {
    url: string
}

interface StripePaymentIntentResponse {
    id: string
    status: string
    amount: number
    currency: string
    livemode: boolean
    latest_charge?: string | { id: string } | null
    last_payment_error?: { code?: string | null; decline_code?: string | null } | null
    customer?: string | { id: string } | null
    metadata?: Record<string, string> | null
}

interface StripeErrorPayload {
    error?: { message?: string; code?: string; type?: string; payment_intent?: StripePaymentIntentResponse }
}

/** PaymentIntent calls give up after this long; a retry is safe (same Idempotency-Key). */
const PAYMENT_INTENT_TIMEOUT_MS = 30_000

/**
 * The real Stripe client, used when PAYMENTS_MODE=stripe. The secret key is
 * injected by the platform at deploy time from the account's connected Stripe
 * integration (see docs/payments.md); it is never present locally.
 */
export class StripeApiWrapper implements StripeWrapper {
    private readonly secretKey: string

    constructor() {
        const secretKey = process.env.STRIPE_SECRET_KEY
        if (secretKey === undefined || secretKey === "") {
            throw new RpcError(
                "FAILED_PRECONDITION",
                "STRIPE_SECRET_KEY is not set. Connect a Stripe account under Integrations " +
                    "and redeploy, or run locally with PAYMENTS_MODE=local.",
            )
        }
        this.secretKey = secretKey
    }

    async createCheckoutSession(request: CreateStripeCheckoutSessionRequest): Promise<StripeCheckoutSession> {
        const mode = request.mode ?? "payment"
        const lines =
            request.lineItems !== undefined && request.lineItems.length > 0
                ? request.lineItems
                : [
                      {
                          name: request.productName,
                          unitAmountMinorUnits: request.amountMinorUnits,
                          quantity: 1,
                      },
                  ]
        if (lines.length > 1 && mode === "subscription") {
            throw new RpcError("INVALID_ARGUMENT", "A subscription checkout session has exactly one line.")
        }
        const body = new URLSearchParams({
            mode,
            success_url: request.successUrl,
            cancel_url: request.cancelUrl,
        })
        lines.forEach((line, index) => {
            body.set(`line_items[${index}][quantity]`, String(line.quantity))
            body.set(`line_items[${index}][price_data][currency]`, request.currency)
            body.set(`line_items[${index}][price_data][unit_amount]`, String(line.unitAmountMinorUnits))
            body.set(`line_items[${index}][price_data][product_data][name]`, line.name)
        })
        if (request.locale !== undefined && request.locale !== "") {
            body.set("locale", request.locale)
        }
        if (mode === "subscription") {
            if (request.recurringInterval === undefined) {
                throw new RpcError(
                    "INVALID_ARGUMENT",
                    "A subscription checkout session needs a recurringInterval.",
                )
            }
            body.set("line_items[0][price_data][recurring][interval]", request.recurringInterval)
        }
        if (request.customerEmail !== undefined && request.customerEmail !== "") {
            body.set("customer_email", request.customerEmail)
        }
        const response = await this.request<StripeSessionResponse>("/checkout/sessions", {
            method: "POST",
            body,
        })
        return toStripeCheckoutSession(response)
    }

    async expireCheckoutSession(sessionId: string): Promise<ExpireStripeCheckoutSessionResult> {
        const path = `/checkout/sessions/${encodeURIComponent(sessionId)}`
        try {
            await this.request<StripeSessionResponse>(`${path}/expire`, {
                method: "POST",
                body: new URLSearchParams(),
            })
            return { outcome: "EXPIRED" }
        } catch (expireError) {
            // Never parse Stripe's message: ask Stripe what state the session is in.
            let session: StripeSessionResponse
            try {
                session = await this.request<StripeSessionResponse>(path, { method: "GET" })
            } catch {
                throw expireError
            }
            if (session.status === "expired") {
                return { outcome: "ALREADY_EXPIRED" }
            }
            if (
                session.status === "complete" &&
                (session.payment_status === "paid" || session.payment_status === "no_payment_required")
            ) {
                return { outcome: "PAID" }
            }
            throw expireError
        }
    }

    async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
        // Expanding the subscription lets one retrieval both verify payment
        // and learn the subscription id for activation.
        const response = await this.request<StripeSessionResponse>(
            `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=subscription`,
            { method: "GET" },
        )
        return toStripeCheckoutSession(response)
    }

    async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
        const response = await this.request<StripeSubscriptionResponse>(
            `/subscriptions/${encodeURIComponent(subscriptionId)}`,
            { method: "GET" },
        )
        return {
            id: response.id,
            status: response.status,
            currentPeriodEndEpochSeconds: response.current_period_end ?? null,
            customerId: idOf(response.customer),
        }
    }

    async createBillingPortalSession(
        request: CreateStripeBillingPortalSessionRequest,
    ): Promise<StripeBillingPortalSession> {
        const body = new URLSearchParams({
            customer: request.customerId,
            return_url: request.returnUrl,
        })
        const response = await this.request<StripePortalSessionResponse>("/billing_portal/sessions", {
            method: "POST",
            body,
        })
        return { url: response.url }
    }

    async createPaymentIntent(request: CreateStripePaymentIntentRequest): Promise<StripePaymentIntent> {
        const body = new URLSearchParams({
            amount: String(request.amountMinorUnits),
            currency: request.currency,
            payment_method: request.paymentMethod,
            confirm: "true",
            // Server-side: no buyer on a page to follow a redirect, so only
            // methods that complete without one are tried.
            "automatic_payment_methods[enabled]": "true",
            "automatic_payment_methods[allow_redirects]": "never",
        })
        if (request.customerId !== undefined && request.customerId !== "") {
            body.set("customer", request.customerId)
            // A saved method charged with nobody present.
            body.set("off_session", "true")
        }
        if (request.description !== undefined && request.description !== "") {
            body.set("description", request.description)
        }
        for (const [key, value] of Object.entries(request.metadata ?? {})) {
            body.set(`metadata[${key}]`, value)
        }
        const reply = await this.send<StripePaymentIntentResponse>("/payment_intents", {
            method: "POST",
            body,
            idempotencyKey: request.idempotencyKey,
            timeoutMs: PAYMENT_INTENT_TIMEOUT_MS,
        })
        if (!reply.ok) {
            // A decline is an answer, not an outage: Stripe returns the
            // PaymentIntent inside the error, and the caller reads its status.
            const declined = (reply.payload as StripeErrorPayload).error?.payment_intent
            if (declined !== undefined && typeof declined.id === "string") {
                return toStripePaymentIntent(declined)
            }
            throw paymentIntentFailure(reply.status, reply.payload)
        }
        return toStripePaymentIntent(reply.payload as StripePaymentIntentResponse)
    }

    async retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
        const reply = await this.send<StripePaymentIntentResponse>(
            `/payment_intents/${encodeURIComponent(paymentIntentId)}`,
            { method: "GET", timeoutMs: PAYMENT_INTENT_TIMEOUT_MS },
        )
        if (!reply.ok) {
            throw paymentIntentFailure(reply.status, reply.payload)
        }
        return toStripePaymentIntent(reply.payload as StripePaymentIntentResponse)
    }

    async findPaymentIntentsByMetadata(key: string, value: string): Promise<StripePaymentIntent[]> {
        // Stripe's search query language; the value is quoted, so escape quotes.
        const query = `metadata['${key.replace(/'/g, "")}']:'${value.replace(/['\\]/g, "")}'`
        const reply = await this.send<{ data: StripePaymentIntentResponse[] }>(
            `/payment_intents/search?${new URLSearchParams({ query, limit: "10" }).toString()}`,
            { method: "GET", timeoutMs: PAYMENT_INTENT_TIMEOUT_MS },
        )
        if (!reply.ok) {
            throw paymentIntentFailure(reply.status, reply.payload)
        }
        return (reply.payload as { data: StripePaymentIntentResponse[] }).data.map(toStripePaymentIntent)
    }

    private async request<TResponse>(
        path: string,
        init: { method: string; body?: URLSearchParams },
    ): Promise<TResponse> {
        const reply = await this.send<TResponse>(path, init)
        if (!reply.ok) {
            throw stripeFailure(reply.status, reply.payload)
        }
        return reply.payload as TResponse
    }

    private async send<TResponse>(
        path: string,
        init: { method: string; body?: URLSearchParams; idempotencyKey?: string; timeoutMs?: number },
    ): Promise<{ ok: boolean; status: number; payload: TResponse | StripeErrorPayload }> {
        let response: Response
        try {
            response = await fetch(`${STRIPE_API_BASE}${path}`, {
                method: init.method,
                headers: {
                    authorization: `Bearer ${this.secretKey}`,
                    ...(init.body !== undefined
                        ? { "content-type": "application/x-www-form-urlencoded" }
                        : {}),
                    ...(init.idempotencyKey !== undefined ? { "idempotency-key": init.idempotencyKey } : {}),
                },
                body: init.body,
                ...(init.timeoutMs !== undefined ? { signal: AbortSignal.timeout(init.timeoutMs) } : {}),
            })
        } catch (error) {
            if (init.timeoutMs === undefined) {
                throw error
            }
            // No answer: the charge may or may not exist at Stripe. Retrying
            // the same call is safe (same reference, same Idempotency-Key).
            throw new RpcError(
                "UNAVAILABLE",
                `Stripe did not answer (${error instanceof Error ? error.message : String(error)}). ` +
                    "Retrying the same call is safe: it never charges twice.",
            )
        }
        const payload = (await response.json()) as TResponse | StripeErrorPayload
        return { ok: response.ok, status: response.status, payload }
    }
}

function stripeFailure(status: number, payload: unknown): RpcError {
    const message =
        (typeof payload === "object" && payload !== null && "error" in payload
            ? (payload as StripeErrorPayload).error?.message
            : undefined) ?? `Stripe request failed with status ${status}.`
    return new RpcError("UNAVAILABLE", `Stripe: ${message}`)
}

/**
 * Maps a failed PaymentIntent call to an RpcError a caller can act on: only
 * a rate limit or a Stripe outage is UNAVAILABLE (retry); a request Stripe
 * rejects (bad parameters, an amount below the minimum, a key reused with
 * different parameters) is not worth retrying blindly.
 */
function paymentIntentFailure(status: number, payload: unknown): RpcError {
    const error =
        typeof payload === "object" && payload !== null ? (payload as StripeErrorPayload).error : undefined
    const message = `Stripe: ${error?.message ?? `request failed with status ${status}.`}`
    if (status === 429 || status >= 500) {
        return new RpcError("UNAVAILABLE", message)
    }
    if (error?.type === "idempotency_error" || status === 409) {
        return new RpcError(
            "FAILED_PRECONDITION",
            `${message} This payment reference was already sent with different details; ` +
                "use a new reference for a different payment.",
        )
    }
    if (status === 400 || status === 404) {
        return new RpcError("INVALID_ARGUMENT", message)
    }
    // 401/403 (the key), 402 without a PaymentIntent, anything else.
    return new RpcError("FAILED_PRECONDITION", message)
}

function toStripePaymentIntent(response: StripePaymentIntentResponse): StripePaymentIntent {
    return {
        id: response.id,
        status: response.status,
        amountMinorUnits: response.amount,
        currency: response.currency,
        livemode: response.livemode === true,
        latestChargeId: idOf(response.latest_charge),
        lastErrorCode: response.last_payment_error?.decline_code ?? response.last_payment_error?.code ?? null,
        customerId: idOf(response.customer),
        metadata: { ...(response.metadata ?? {}) },
    }
}

function toStripeCheckoutSession(response: StripeSessionResponse): StripeCheckoutSession {
    return {
        id: response.id,
        url: response.url,
        paymentStatus: response.payment_status,
        customerEmail: response.customer_details?.email ?? null,
        subscriptionId: idOf(response.subscription),
        customerId: idOf(response.customer),
    }
}

function idOf(value: string | { id: string } | null | undefined): string | null {
    if (value == null) {
        return null
    }
    return typeof value === "string" ? value : value.id
}
