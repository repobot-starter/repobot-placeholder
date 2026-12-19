import { createHash, randomUUID } from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import { paymentsDb } from "../../Data/PaymentsDatabase.js"
import {
    getStripeWrapper,
    StripePaymentIntent,
    StripeWrapper,
} from "../../DependencyWrappers/StripeWrapper/index.js"
import { Env } from "../../Utils/Env.js"
import { RpcError, checkArgument } from "../../Utils/RpcError.js"
import { ServerChargeRow, serverChargesTable } from "./ServerChargeTable.js"

/**
 * Server-side charges (paymentsService.chargeTestOrSaved / retrieveCharge;
 * docs/payments.md "Server-side charges").
 *
 * Money safety, in order:
 * - Production rules apply unless the deploy is EXPLICITLY development
 *   (DEPLOY_POSTURE=dev) with a Stripe TEST key. Unset or unknown posture is
 *   production; a live key is production on any posture.
 * - One payment per app reference: the reference is stored with the
 *   PaymentIntent that pays it (server_charges). A repeat reuses that
 *   PaymentIntent, a day or a month later; only a declined or canceled one
 *   is followed by a new attempt.
 * - The Stripe Idempotency-Key is derived from the stored row (random per
 *   row, plus the attempt number), so a retry inside Stripe's ~24 h window
 *   gets the same PaymentIntent even if the answer was lost; after it, the
 *   lost answer is found again by its metadata before anything is re-sent.
 * - A payment still in flight (processing, needs the customer) is "pending",
 *   never reported as a failure: poll retrieveCharge, never charge again.
 */

/** Upper bound on one server-side charge, in minor units (Stripe's own USD maximum). */
export const MAX_SERVER_CHARGE_MINOR_UNITS = 99_999_999

/** Metadata keys the kernel writes on every PaymentIntent it creates; refused in the app's own metadata. */
export const SERVER_CHARGE_METADATA = {
    reference: "spaceboy_reference",
    attempt: "spaceboy_charge",
} as const

/** Stripe forgets an Idempotency-Key after about 24 hours; past this, a lost answer is searched for instead. */
const STRIPE_IDEMPOTENCY_TRUST_MS = 23 * 60 * 60 * 1000

/** What a charge came to. Only "declined" and "canceled" may be followed by another attempt. */
export type ServerChargeOutcome = "succeeded" | "pending" | "declined" | "canceled"

/** A server-side charge (PaymentsService.chargeTestOrSaved). */
export interface ServerChargeRequest {
    /**
     * Your own reference for this one payment, e.g. `ride:${ride.id}`. The
     * same reference is charged at most once, however often or late the call
     * is repeated; a decline lets the same reference try again (another card).
     */
    reference: string
    /** Decided server-side from your own records, never from client input. Minor units (cents). */
    amountMinorUnits: number
    /** Three-letter ISO code, e.g. "usd". */
    currency: string
    /** A saved method ("pm_..."), or on development a Stripe test method such as "pm_card_visa". */
    paymentMethod: string
    /** The Stripe customer owning a saved method; required on production. */
    customerId?: string
    description?: string
    /** Up to 18 string values, e.g. { rideId }; shown in Stripe and searchable there. */
    metadata?: Record<string, string>
}

export interface ServerCharge {
    /** "pi_..." (Stripe), or "pi_simulated_..." under PAYMENTS_MODE=local. */
    id: string
    /** Your reference for this payment (null for a PaymentIntent the kernel did not create). */
    reference: string | null
    /** Stripe's PaymentIntent status, as Stripe reports it. */
    status: string
    /**
     * - "succeeded": the money was captured.
     * - "pending": still in flight (processing, or waiting for the customer).
     *   NOT a decline: poll retrieveCharge(id); never charge again.
     * - "declined": the method was refused (see lastErrorCode); the same
     *   reference may be retried with another method.
     * - "canceled": the PaymentIntent was canceled; nothing was taken.
     */
    outcome: ServerChargeOutcome
    amountMinorUnits: number
    currency: string
    /** False on test keys: no real money moved. */
    livemode: boolean
    /** True under PAYMENTS_MODE=local: nothing was sent to Stripe. */
    simulated: boolean
    latestChargeId: string | null
    /** Why the last attempt failed (e.g. "card_declined"); null otherwise. */
    lastErrorCode: string | null
    /** The Stripe customer charged ("cus_..."), or null. */
    customerId: string | null
    /** The PaymentIntent's metadata: yours, plus spaceboy_reference. */
    metadata: Record<string, string>
}

/** Stripe status → outcome. Anything unknown is "pending": never a reason to charge again. */
export function outcomeOfStatus(status: string): ServerChargeOutcome {
    switch (status) {
        case "succeeded":
            return "succeeded"
        case "requires_payment_method":
            return "declined"
        case "canceled":
            return "canceled"
        default:
            // processing, requires_action, requires_confirmation, requires_capture, ...
            return "pending"
    }
}

/**
 * True when the charge must follow production rules (no Stripe test
 * methods, a saved method with its customer). Fail closed: only an explicit
 * DEPLOY_POSTURE=dev with a Stripe TEST key is development. PAYMENTS_MODE=
 * local sends nothing, so it is never charged (and Env.ts allows it only in
 * the emulator, tests and dev posture).
 */
export function productionChargeRules(env: Env): boolean {
    if (env.PAYMENTS_MODE === "local") {
        return false
    }
    const key = env.STRIPE_SECRET_KEY?.trim() ?? ""
    const testKey = /^(sk|rk)_test_/.test(key)
    return env.DEPLOY_POSTURE !== "dev" || !testKey
}

type ParsedRequest = Omit<ServerChargeRequest, "reference"> & { reference: string }

export function parseServerChargeRequest(request: ServerChargeRequest, env: Env): ParsedRequest {
    const reference = (request.reference ?? "").trim()
    checkArgument(
        reference !== "" && reference.length <= 255,
        "reference must be 1-255 characters: your own id for this one payment, e.g. `ride:${ride.id}`.",
    )
    checkArgument(
        Number.isInteger(request.amountMinorUnits) &&
            request.amountMinorUnits > 0 &&
            request.amountMinorUnits <= MAX_SERVER_CHARGE_MINOR_UNITS,
        `amountMinorUnits must be a whole number from 1 to ${MAX_SERVER_CHARGE_MINOR_UNITS} (cents for USD).`,
    )
    const currency = request.currency.trim().toLowerCase()
    checkArgument(/^[a-z]{3}$/.test(currency), "currency must be a three-letter ISO code, e.g. usd.")
    const paymentMethod = request.paymentMethod.trim()
    checkArgument(
        /^pm_[A-Za-z0-9_]+$/.test(paymentMethod),
        "paymentMethod must be a Stripe payment method id (pm_...).",
    )
    const customerId = request.customerId?.trim() || undefined
    checkArgument(
        customerId === undefined || /^cus_[A-Za-z0-9]+$/.test(customerId),
        "customerId must be a Stripe customer id (cus_...).",
    )
    const metadata = request.metadata ?? undefined
    if (metadata !== undefined) {
        const entries = Object.entries(metadata)
        checkArgument(entries.length <= 18, "metadata takes at most 18 keys.")
        for (const [key, value] of entries) {
            checkArgument(
                /^[A-Za-z0-9_-]{1,40}$/.test(key) && typeof value === "string" && value.length <= 500,
                "metadata keys are 1-40 letters, digits, - or _, and values strings of at most 500 characters.",
            )
            checkArgument(
                !key.startsWith("spaceboy_"),
                "metadata keys starting spaceboy_ are the kernel's own.",
            )
        }
    }
    if (productionChargeRules(env)) {
        // Production charges real cards: Stripe's test methods are a
        // development tool, and a charge needs a method the customer saved.
        checkArgument(
            !/^pm_card_/.test(paymentMethod),
            "Stripe test payment methods (pm_card_...) are for development (DEPLOY_POSTURE=dev with a Stripe " +
                "test key); this deploy follows production rules: charge a method the customer saved.",
        )
        checkArgument(
            customerId !== undefined,
            "This deploy follows production rules: a charge needs the customerId that owns the saved payment method.",
        )
    }
    return {
        reference,
        amountMinorUnits: request.amountMinorUnits,
        currency,
        paymentMethod,
        ...(customerId !== undefined ? { customerId } : {}),
        ...(request.description ? { description: request.description.slice(0, 1000) } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
    }
}

export function toServerCharge(intent: StripePaymentIntent): ServerCharge {
    return {
        id: intent.id,
        reference: intent.metadata[SERVER_CHARGE_METADATA.reference] ?? null,
        status: intent.status,
        outcome: outcomeOfStatus(intent.status),
        amountMinorUnits: intent.amountMinorUnits,
        currency: intent.currency,
        livemode: intent.livemode,
        simulated: false,
        latestChargeId: intent.latestChargeId,
        lastErrorCode: intent.lastErrorCode,
        customerId: intent.customerId,
        metadata: intent.metadata,
    }
}

/** PAYMENTS_MODE=local: nothing is sent; the same reference always gets the same id. */
export function simulatedServerCharge(charge: ParsedRequest): ServerCharge {
    const declined = charge.paymentMethod === "pm_card_chargeDeclined"
    return {
        id: `pi_simulated_${createHash("sha256").update(charge.reference).digest("hex").slice(0, 24)}`,
        reference: charge.reference,
        status: declined ? "requires_payment_method" : "succeeded",
        outcome: declined ? "declined" : "succeeded",
        amountMinorUnits: charge.amountMinorUnits,
        currency: charge.currency,
        livemode: false,
        simulated: true,
        latestChargeId: null,
        lastErrorCode: declined ? "card_declined" : null,
        customerId: charge.customerId ?? null,
        metadata: { ...(charge.metadata ?? {}), [SERVER_CHARGE_METADATA.reference]: charge.reference },
    }
}

function attemptTag(row: ServerChargeRow): string {
    return `${row.chargeKey}:${row.attempt}`
}

/** Clock seam for tests (the 24-hour Stripe idempotency window). */
let now: () => Date = () => new Date()
export function setServerChargeClockForTests(clock: (() => Date) | undefined): void {
    now = clock ?? (() => new Date())
}

/**
 * Stripe mode. Claims (or finds) the reference's row, then either returns
 * the PaymentIntent already paying it or sends one attempt, keyed so a
 * retry can never create a second one.
 */
export async function chargeWithStripe(charge: ParsedRequest): Promise<ServerCharge> {
    const stripe = requireMethods(getStripeWrapper())
    let row = await claimRow(charge)
    // At most a few rounds: a stored intent that was declined moves to the
    // next attempt; a lost answer is recovered; then one create.
    for (let round = 0; round < 4; round += 1) {
        if (row.paymentIntentId !== null) {
            const current = await stripe.retrievePaymentIntent(row.paymentIntentId)
            await recordIntent(row, current)
            const outcome = outcomeOfStatus(current.status)
            if (outcome !== "declined" && outcome !== "canceled") {
                // Succeeded or still in flight: this reference is paid (or
                // being paid). Never charge it again.
                return toServerCharge(current)
            }
            row = await nextAttempt(row)
            continue
        }
        if (now().getTime() - row.attemptStartedAt.getTime() > STRIPE_IDEMPOTENCY_TRUST_MS) {
            // The attempt was sent over a day ago and its answer never
            // stored. Stripe has forgotten the key, so a resend could charge
            // twice: look for what that attempt created first.
            if (stripe.findPaymentIntentsByMetadata === undefined) {
                throw new RpcError(
                    "FAILED_PRECONDITION",
                    `The charge for reference ${charge.reference} was sent over a day ago and its answer was lost; ` +
                        "this Stripe wrapper cannot search for it. Check the Stripe Dashboard before charging again.",
                )
            }
            const found = await stripe.findPaymentIntentsByMetadata(
                SERVER_CHARGE_METADATA.attempt,
                attemptTag(row),
            )
            if (found.length > 0) {
                row = await recordIntent(row, found[0]!)
                continue
            }
            row = await restartAttemptClock(row)
        }
        const intent = await stripe.createPaymentIntent({
            amountMinorUnits: charge.amountMinorUnits,
            currency: charge.currency,
            paymentMethod: charge.paymentMethod,
            ...(charge.customerId !== undefined ? { customerId: charge.customerId } : {}),
            ...(charge.description !== undefined ? { description: charge.description } : {}),
            metadata: {
                ...(charge.metadata ?? {}),
                [SERVER_CHARGE_METADATA.reference]: charge.reference,
                [SERVER_CHARGE_METADATA.attempt]: attemptTag(row),
            },
            idempotencyKey: `spaceboy-charge:${attemptTag(row)}`,
        })
        await recordIntent(row, intent)
        return toServerCharge(intent)
    }
    throw new RpcError(
        "ABORTED",
        `The charge for reference ${charge.reference} changed while it was read; try again.`,
    )
}

/** Stripe's record of a PaymentIntent; refreshes the stored status when the kernel made it. */
export async function retrieveWithStripe(paymentIntentId: string): Promise<ServerCharge> {
    const stripe = requireMethods(getStripeWrapper())
    const intent = await stripe.retrievePaymentIntent(paymentIntentId)
    await paymentsDb
        .update(serverChargesTable)
        .set({ status: intent.status, rowUpdatedAt: now() })
        .where(eq(serverChargesTable.paymentIntentId, intent.id))
    return toServerCharge(intent)
}

function requireMethods(
    stripe: StripeWrapper,
): StripeWrapper & Required<Pick<StripeWrapper, "createPaymentIntent" | "retrievePaymentIntent">> {
    if (stripe.createPaymentIntent === undefined || stripe.retrievePaymentIntent === undefined) {
        throw new RpcError(
            "FAILED_PRECONDITION",
            "This Stripe wrapper cannot create or read PaymentIntents; update it from the kernel.",
        )
    }
    return stripe as StripeWrapper &
        Required<Pick<StripeWrapper, "createPaymentIntent" | "retrievePaymentIntent">>
}

async function claimRow(charge: ParsedRequest): Promise<ServerChargeRow> {
    await paymentsDb
        .insert(serverChargesTable)
        .values({
            reference: charge.reference,
            chargeKey: `sbc_${randomUUID().replace(/-/g, "")}`,
            amountMinorUnits: charge.amountMinorUnits,
            currency: charge.currency,
            attempt: 1,
            attemptStartedAt: now(),
        })
        .onConflictDoNothing({ target: serverChargesTable.reference })
    const [row] = await paymentsDb
        .select()
        .from(serverChargesTable)
        .where(eq(serverChargesTable.reference, charge.reference))
    if (row === undefined) {
        throw new RpcError("ABORTED", "The charge record could not be read back; try again.")
    }
    if (row.amountMinorUnits !== charge.amountMinorUnits || row.currency !== charge.currency) {
        throw new RpcError(
            "FAILED_PRECONDITION",
            `Reference ${charge.reference} is already a charge of ${row.amountMinorUnits} ${row.currency}; ` +
                "one reference is one payment of one amount. Use a new reference for a different payment.",
        )
    }
    return row
}

async function recordIntent(row: ServerChargeRow, intent: StripePaymentIntent): Promise<ServerChargeRow> {
    const [updated] = await paymentsDb
        .update(serverChargesTable)
        .set({ paymentIntentId: intent.id, status: intent.status, rowUpdatedAt: now() })
        .where(
            and(eq(serverChargesTable.reference, row.reference), eq(serverChargesTable.attempt, row.attempt)),
        )
        .returning()
    return updated ?? (await reread(row))
}

/** After a decline: the next attempt, claimed atomically (a racing caller reuses the winner's). */
async function nextAttempt(row: ServerChargeRow): Promise<ServerChargeRow> {
    const [updated] = await paymentsDb
        .update(serverChargesTable)
        .set({
            attempt: sql`${serverChargesTable.attempt} + 1`,
            attemptStartedAt: now(),
            paymentIntentId: null,
            status: null,
            rowUpdatedAt: now(),
        })
        .where(
            and(eq(serverChargesTable.reference, row.reference), eq(serverChargesTable.attempt, row.attempt)),
        )
        .returning()
    return updated ?? (await reread(row))
}

async function restartAttemptClock(row: ServerChargeRow): Promise<ServerChargeRow> {
    const [updated] = await paymentsDb
        .update(serverChargesTable)
        .set({ attemptStartedAt: now(), rowUpdatedAt: now() })
        .where(
            and(eq(serverChargesTable.reference, row.reference), eq(serverChargesTable.attempt, row.attempt)),
        )
        .returning()
    return updated ?? (await reread(row))
}

async function reread(row: ServerChargeRow): Promise<ServerChargeRow> {
    const [current] = await paymentsDb
        .select()
        .from(serverChargesTable)
        .where(eq(serverChargesTable.reference, row.reference))
    return current ?? row
}
