import { randomUUID } from "node:crypto"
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
} from "../../../src/DependencyWrappers/StripeWrapper/index.js"

/**
 * The shared Stripe fake for PAYMENTS_MODE=stripe tests. Install with
 * setStripeWrapperForTests(fake) and restore with
 * setStripeWrapperForTests(undefined) in a finally/afterEach. Mutate the
 * public fields to script what "Stripe" reports back.
 */
export class FakeStripeWrapper implements StripeWrapper {
    /** Every createCheckoutSession request, for asserting what was sent to Stripe. */
    createdRequests: CreateStripeCheckoutSessionRequest[] = []
    /** Every expireCheckoutSession call (Stripe session ids). */
    expiredSessionIds: string[] = []
    /** What expireCheckoutSession reports. */
    expireOutcome: ExpireStripeCheckoutSessionResult["outcome"] = "EXPIRED"
    /** Every createBillingPortalSession request. */
    portalRequests: CreateStripeBillingPortalSessionRequest[] = []

    /** What retrieveCheckoutSession reports as payment_status. */
    paymentStatus = "unpaid"
    /** The buyer email retrieveCheckoutSession reports. */
    customerEmail: string | null = null
    /** The subscription id retrieveCheckoutSession reports (subscription mode). */
    subscriptionId: string | null = null
    /** The customer id retrieve calls report. */
    customerId: string | null = null
    /** What retrieveSubscription reports as the Stripe status. */
    subscriptionStatus = "active"
    /** What retrieveSubscription reports as current_period_end. */
    currentPeriodEndEpochSeconds: number | null = null
    /** The Billing Portal URL createBillingPortalSession returns. */
    portalUrl = "https://billing.stripe.com/p/session/test_fake"
    /** Every createPaymentIntent request. */
    paymentIntentRequests: CreateStripePaymentIntentRequest[] = []
    /** What createPaymentIntent reports as the status ("succeeded", "requires_payment_method", ...). */
    paymentIntentStatus = "succeeded"
    /** PaymentIntents created so far, by id (retrievePaymentIntent reads them). */
    paymentIntents = new Map<string, StripePaymentIntent>()
    /** Ids of PaymentIntents actually created (a repeated Idempotency-Key adds none). */
    createdIntentIds: string[] = []
    /** Every retrievePaymentIntent id. */
    retrievedIntentIds: string[] = []
    /** Every findPaymentIntentsByMetadata call. */
    searches: { key: string; value: string }[] = []
    /** When true, the next create succeeds at "Stripe" but its answer is lost (throws). */
    loseNextAnswer = false
    /** When true, the next create never reaches "Stripe" (throws, nothing created). */
    failNextCreate = false
    private idempotencyMemory = new Map<string, string>()

    async createCheckoutSession(request: CreateStripeCheckoutSessionRequest): Promise<StripeCheckoutSession> {
        this.createdRequests.push(request)
        return {
            id: `cs_test_${randomUUID().slice(0, 8)}`,
            url: "https://checkout.stripe.com/c/pay/cs_test_fake",
            paymentStatus: "unpaid",
            customerEmail: null,
            subscriptionId: null,
            customerId: null,
        }
    }

    async expireCheckoutSession(sessionId: string): Promise<ExpireStripeCheckoutSessionResult> {
        this.expiredSessionIds.push(sessionId)
        return { outcome: this.expireOutcome }
    }

    async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
        return {
            id: sessionId,
            url: null,
            paymentStatus: this.paymentStatus,
            customerEmail: this.customerEmail,
            subscriptionId: this.subscriptionId,
            customerId: this.customerId,
        }
    }

    async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
        return {
            id: subscriptionId,
            status: this.subscriptionStatus,
            currentPeriodEndEpochSeconds: this.currentPeriodEndEpochSeconds,
            customerId: this.customerId,
        }
    }

    async createBillingPortalSession(
        request: CreateStripeBillingPortalSessionRequest,
    ): Promise<StripeBillingPortalSession> {
        this.portalRequests.push(request)
        return { url: this.portalUrl }
    }

    async createPaymentIntent(request: CreateStripePaymentIntentRequest): Promise<StripePaymentIntent> {
        this.paymentIntentRequests.push(request)
        if (this.failNextCreate) {
            this.failNextCreate = false
            throw new Error("simulated network failure before Stripe saw the request")
        }
        // Stripe's Idempotency-Key: the same key returns the same PaymentIntent
        // (until forgetIdempotencyKeys(), which stands in for Stripe's ~24 h).
        const remembered = this.idempotencyMemory.get(request.idempotencyKey)
        if (remembered !== undefined) {
            return this.paymentIntents.get(remembered)!
        }
        const status = this.paymentIntentStatus
        const intent: StripePaymentIntent = {
            id: `pi_test${randomUUID().replace(/-/g, "").slice(0, 16)}`,
            status,
            amountMinorUnits: request.amountMinorUnits,
            currency: request.currency,
            livemode: false,
            latestChargeId: status === "succeeded" ? `ch_test${randomUUID().slice(0, 8)}` : null,
            lastErrorCode: status === "requires_payment_method" ? "card_declined" : null,
            customerId: request.customerId ?? null,
            metadata: { ...(request.metadata ?? {}) },
        }
        this.paymentIntents.set(intent.id, intent)
        this.idempotencyMemory.set(request.idempotencyKey, intent.id)
        this.createdIntentIds.push(intent.id)
        if (this.loseNextAnswer) {
            // Stripe created it, but the answer never arrived.
            this.loseNextAnswer = false
            throw new Error("simulated network failure after Stripe created the PaymentIntent")
        }
        return intent
    }

    async retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
        this.retrievedIntentIds.push(paymentIntentId)
        const intent = this.paymentIntents.get(paymentIntentId)
        if (intent === undefined) {
            throw new Error(`No such payment_intent: ${paymentIntentId}`)
        }
        return intent
    }

    async findPaymentIntentsByMetadata(key: string, value: string): Promise<StripePaymentIntent[]> {
        this.searches.push({ key, value })
        return [...this.paymentIntents.values()].filter((intent) => intent.metadata[key] === value)
    }

    /** Stands in for Stripe forgetting Idempotency-Keys after about 24 hours. */
    forgetIdempotencyKeys(): void {
        this.idempotencyMemory.clear()
    }

    /** Sets a stored PaymentIntent's status, as Stripe would when it settles. */
    settle(paymentIntentId: string, status: string): void {
        const intent = this.paymentIntents.get(paymentIntentId)!
        this.paymentIntents.set(paymentIntentId, {
            ...intent,
            status,
            lastErrorCode: status === "requires_payment_method" ? "card_declined" : null,
        })
    }
}
