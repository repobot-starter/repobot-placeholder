import { expect } from "chai"
import {
    StripeApiWrapper,
    setStripeWrapperForTests,
} from "../../src/DependencyWrappers/StripeWrapper/index.js"
import { eq } from "drizzle-orm"
import { paymentsDb } from "../../src/Data/PaymentsDatabase.js"
import { paymentsService, ServerChargeRequest } from "../../src/Services/Payments/PaymentsService.js"
import { serverChargesTable } from "../../src/Services/Payments/ServerChargeTable.js"
import { setServerChargeClockForTests } from "../../src/Services/Payments/ServerCharges.js"
import { resetValidatedEnvForTests } from "../../src/Utils/Env.js"
import { RpcError } from "../../src/Utils/RpcError.js"
import { FakeStripeWrapper } from "../Utils/Helpers/FakeStripeWrapper.js"

/** Runs block with env overrides (undefined deletes), restoring them and the validated env after. */
async function withEnv(
    overrides: Record<string, string | undefined>,
    block: () => Promise<void>,
): Promise<void> {
    const previous: Record<string, string | undefined> = {}
    for (const [name, value] of Object.entries(overrides)) {
        previous[name] = process.env[name]
        if (value === undefined) {
            delete process.env[name]
        } else {
            process.env[name] = value
        }
    }
    resetValidatedEnvForTests()
    try {
        await block()
    } finally {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[name]
            } else {
                process.env[name] = value
            }
        }
        resetValidatedEnvForTests()
    }
}

type Reply = { status: number; body: unknown }

/** Stubs global fetch for the Stripe API; records method, path, headers and body. */
async function withStubbedStripe(
    replies: Record<string, Reply>,
    block: (calls: { key: string; headers: Record<string, string>; body: string }[]) => Promise<void>,
): Promise<void> {
    const originalFetch = globalThis.fetch
    const originalKey = process.env.STRIPE_SECRET_KEY
    const calls: { key: string; headers: Record<string, string>; body: string }[] = []
    // Placeholder built at run time; never a real key.
    process.env.STRIPE_SECRET_KEY = ["placeholder", "key", String(Date.now())].join("_")
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const key = `${init?.method ?? "GET"} ${String(url).replace("https://api.stripe.com/v1", "")}`
        calls.push({
            key,
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: init?.body === undefined ? "" : String(init.body),
        })
        const reply = replies[key]
        if (reply === undefined) {
            throw new Error(`unexpected request ${key}`)
        }
        return new Response(JSON.stringify(reply.body), { status: reply.status })
    }) as typeof fetch
    try {
        await block(calls)
    } finally {
        globalThis.fetch = originalFetch
        if (originalKey === undefined) {
            delete process.env.STRIPE_SECRET_KEY
        } else {
            process.env.STRIPE_SECRET_KEY = originalKey
        }
    }
}

const intent = {
    id: "pi_test123",
    status: "succeeded",
    amount: 1250,
    currency: "usd",
    livemode: false,
    latest_charge: "ch_test123",
    last_payment_error: null,
}

// Placeholders built at run time; never real keys.
const TEST_KEY = ["sk", "test", "placeholder0000"].join("_")
const LIVE_KEY = ["sk", "live", "placeholder0000"].join("_")
const RESTRICTED_LIVE_KEY = ["rk", "live", "placeholder0000"].join("_")
const DEV = { PAYMENTS_MODE: "stripe", DEPLOY_POSTURE: "dev", STRIPE_SECRET_KEY: TEST_KEY }

async function storedCharge(reference: string) {
    const [row] = await paymentsDb
        .select()
        .from(serverChargesTable)
        .where(eq(serverChargesTable.reference, reference))
    return row
}

describe("Server-side charges (PaymentsService.chargeTestOrSaved)", function () {
    let fake: FakeStripeWrapper
    let clock: Date

    beforeEach(function () {
        fake = new FakeStripeWrapper()
        setStripeWrapperForTests(fake)
        clock = new Date("2026-12-17T12:00:00Z")
        setServerChargeClockForTests(() => clock)
    })

    afterEach(function () {
        setStripeWrapperForTests(undefined)
        setServerChargeClockForTests(undefined)
    })

    it("stripe mode: creates a PaymentIntent keyed by the stored reference, and Stripe's record verifies it", async function () {
        await withEnv(DEV, async () => {
            const charge = await paymentsService.chargeTestOrSaved({
                reference: "ride:42",
                amountMinorUnits: 1250,
                currency: "USD",
                paymentMethod: "pm_card_visa",
                metadata: { rideId: "42" },
            })
            expect([charge.outcome, charge.simulated, charge.livemode, charge.reference]).to.deep.equal([
                "succeeded",
                false,
                false,
                "ride:42",
            ])
            expect(charge.id).to.match(/^pi_/)
            const sent = fake.paymentIntentRequests[0]!
            const row = await storedCharge("ride:42")
            expect(row!.paymentIntentId).to.equal(charge.id)
            expect(sent.idempotencyKey).to.equal(`spaceboy-charge:${row!.chargeKey}:1`)
            expect(row!.chargeKey).to.match(/^sbc_[0-9a-f]{32}$/)
            expect(sent.metadata).to.deep.equal({
                rideId: "42",
                spaceboy_reference: "ride:42",
                spaceboy_charge: `${row!.chargeKey}:1`,
            })
            const verified = await paymentsService.retrieveCharge(charge.id)
            expect([
                verified.outcome,
                verified.amountMinorUnits,
                verified.livemode,
                verified.reference,
            ]).to.deep.equal(["succeeded", 1250, false, "ride:42"])
            expect(verified.metadata.rideId).to.equal("42")
        })
    })

    it("a repeat of the same reference, even after Stripe forgot the key (> 24 h), reuses the PaymentIntent", async function () {
        await withEnv(DEV, async () => {
            const request = {
                reference: "ride:1",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            const first = await paymentsService.chargeTestOrSaved(request)
            clock = new Date(clock.getTime() + 3 * 24 * 60 * 60 * 1000)
            fake.forgetIdempotencyKeys()
            const again = await paymentsService.chargeTestOrSaved(request)
            const third = await paymentsService.chargeTestOrSaved({
                ...request,
                paymentMethod: "pm_card_mastercard",
            })
            expect([again.id, third.id]).to.deep.equal([first.id, first.id])
            expect(fake.createdIntentIds).to.have.length(1)
            expect(fake.paymentIntentRequests).to.have.length(1)
        })
    })

    it("a lost answer inside Stripe's window: the retry sends the same key and gets the same PaymentIntent", async function () {
        await withEnv(DEV, async () => {
            const request = {
                reference: "ride:2",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            fake.loseNextAnswer = true
            await expect(paymentsService.chargeTestOrSaved(request)).to.be.rejectedWith("network failure")
            expect((await storedCharge("ride:2"))!.paymentIntentId).to.equal(null)
            const retried = await paymentsService.chargeTestOrSaved(request)
            expect(fake.createdIntentIds).to.deep.equal([retried.id])
            expect(fake.paymentIntentRequests.map((r) => r.idempotencyKey)).to.have.members([
                fake.paymentIntentRequests[0]!.idempotencyKey,
                fake.paymentIntentRequests[0]!.idempotencyKey,
            ])
            expect((await storedCharge("ride:2"))!.paymentIntentId).to.equal(retried.id)
        })
    })

    it("a lost answer retried after 24 h is found by its metadata, not charged again", async function () {
        await withEnv(DEV, async () => {
            const request = {
                reference: "ride:3",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            fake.loseNextAnswer = true
            await expect(paymentsService.chargeTestOrSaved(request)).to.be.rejected
            clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000)
            fake.forgetIdempotencyKeys()
            const retried = await paymentsService.chargeTestOrSaved(request)
            expect(fake.createdIntentIds).to.deep.equal([retried.id])
            expect(fake.searches).to.have.length(1)
            expect(retried.outcome).to.equal("succeeded")
        })
    })

    it("a request that never reached Stripe, retried after 24 h, is searched for and then sent once", async function () {
        await withEnv(DEV, async () => {
            const request = {
                reference: "ride:4",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            fake.failNextCreate = true
            await expect(paymentsService.chargeTestOrSaved(request)).to.be.rejected
            clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000)
            const retried = await paymentsService.chargeTestOrSaved(request)
            expect(fake.searches).to.have.length(1)
            expect(fake.createdIntentIds).to.deep.equal([retried.id])
        })
    })

    it("processing is pending, not a failure; a repeat never charges again; it settles via retrieveCharge", async function () {
        fake.paymentIntentStatus = "processing"
        await withEnv(DEV, async () => {
            const request = {
                reference: "ride:5",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            const first = await paymentsService.chargeTestOrSaved(request)
            expect([first.status, first.outcome, first.lastErrorCode]).to.deep.equal([
                "processing",
                "pending",
                null,
            ])
            const again = await paymentsService.chargeTestOrSaved(request)
            expect(again.id).to.equal(first.id)
            expect(fake.createdIntentIds).to.have.length(1)
            fake.settle(first.id, "succeeded")
            expect((await paymentsService.retrieveCharge(first.id)).outcome).to.equal("succeeded")
            expect((await storedCharge("ride:5"))!.status).to.equal("succeeded")
        })
    })

    it("requires_action is pending too", async function () {
        fake.paymentIntentStatus = "requires_action"
        await withEnv(DEV, async () => {
            const charge = await paymentsService.chargeTestOrSaved({
                reference: "ride:6",
                amountMinorUnits: 700,
                currency: "usd",
                paymentMethod: "pm_card_authenticationRequired",
            })
            expect(charge.outcome).to.equal("pending")
        })
    })

    it("a decline is returned, and the same reference may then try another method (a new attempt)", async function () {
        fake.paymentIntentStatus = "requires_payment_method"
        await withEnv(DEV, async () => {
            const base = { reference: "ride:43", amountMinorUnits: 500, currency: "usd" }
            const declined = await paymentsService.chargeTestOrSaved({
                ...base,
                paymentMethod: "pm_card_chargeDeclined",
            })
            expect([declined.outcome, declined.lastErrorCode]).to.deep.equal(["declined", "card_declined"])
            fake.paymentIntentStatus = "succeeded"
            const paid = await paymentsService.chargeTestOrSaved({ ...base, paymentMethod: "pm_card_visa" })
            expect(paid.outcome).to.equal("succeeded")
            expect(paid.id).to.not.equal(declined.id)
            const row = await storedCharge("ride:43")
            expect([row!.attempt, row!.paymentIntentId]).to.deep.equal([2, paid.id])
            expect(fake.paymentIntentRequests[1]!.idempotencyKey).to.equal(
                `spaceboy-charge:${row!.chargeKey}:2`,
            )
            const repeat = await paymentsService.chargeTestOrSaved({ ...base, paymentMethod: "pm_card_visa" })
            expect(repeat.id).to.equal(paid.id)
            expect(fake.createdIntentIds).to.have.length(2)
        })
    })

    it("one reference is one payment of one amount", async function () {
        await withEnv(DEV, async () => {
            const base = { reference: "ride:44", currency: "usd", paymentMethod: "pm_card_visa" }
            await paymentsService.chargeTestOrSaved({ ...base, amountMinorUnits: 500 })
            await expect(
                paymentsService.chargeTestOrSaved({ ...base, amountMinorUnits: 600 }),
            ).to.be.rejectedWith("one reference is one payment")
            expect(fake.createdIntentIds).to.have.length(1)
        })
    })

    it("local mode: simulated, nothing sent or stored, the same id for the same reference", async function () {
        await withEnv({ PAYMENTS_MODE: "local" }, async () => {
            const request = {
                reference: "ride:7",
                amountMinorUnits: 900,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            const first = await paymentsService.chargeTestOrSaved(request)
            const again = await paymentsService.chargeTestOrSaved(request)
            expect([first.simulated, first.outcome]).to.deep.equal([true, "succeeded"])
            expect(first.id).to.match(/^pi_simulated_/)
            expect(again.id).to.equal(first.id)
            const declined = await paymentsService.chargeTestOrSaved({
                ...request,
                reference: "ride:8",
                paymentMethod: "pm_card_chargeDeclined",
            })
            expect(declined.outcome).to.equal("declined")
            expect(fake.paymentIntentRequests).to.have.length(0)
            expect(await storedCharge("ride:7")).to.equal(undefined)
            await expect(paymentsService.retrieveCharge(first.id)).to.be.rejectedWith(
                "simulated charges are not stored",
            )
        })
    })

    describe("production rules fail closed", function () {
        const testMethod = {
            reference: "r:1",
            amountMinorUnits: 1000,
            currency: "usd",
            paymentMethod: "pm_card_visa",
        }
        const noCustomer = {
            reference: "r:2",
            amountMinorUnits: 1000,
            currency: "usd",
            paymentMethod: "pm_1Saved",
        }

        for (const [label, env] of [
            [
                "prod posture",
                { PAYMENTS_MODE: "stripe", DEPLOY_POSTURE: "prod", STRIPE_SECRET_KEY: TEST_KEY },
            ],
            // The reviewer's case: posture unset with PAYMENTS_MODE=stripe.
            [
                "unset posture",
                { PAYMENTS_MODE: "stripe", DEPLOY_POSTURE: undefined, STRIPE_SECRET_KEY: TEST_KEY },
            ],
            ["dev posture with a live secret key", { ...DEV, STRIPE_SECRET_KEY: LIVE_KEY }],
            ["dev posture with a live restricted key", { ...DEV, STRIPE_SECRET_KEY: RESTRICTED_LIVE_KEY }],
            ["prod posture with a live key", { ...DEV, DEPLOY_POSTURE: "prod", STRIPE_SECRET_KEY: LIVE_KEY }],
            ["dev posture with no key", { ...DEV, STRIPE_SECRET_KEY: undefined }],
            ["dev posture with an unrecognised key", { ...DEV, STRIPE_SECRET_KEY: "placeholder_key_0000" }],
        ] as const) {
            it(`${label}: refuses test methods and a charge without customerId; nothing is sent`, async function () {
                await withEnv(env, async () => {
                    await expect(
                        paymentsService.chargeTestOrSaved({ ...testMethod, customerId: "cus_abc" }),
                    ).to.be.rejectedWith("for development")
                    await expect(paymentsService.chargeTestOrSaved(noCustomer)).to.be.rejectedWith(
                        "customerId",
                    )
                    expect(fake.paymentIntentRequests).to.have.length(0)
                    expect(await storedCharge("r:1")).to.equal(undefined)
                    const charge = await paymentsService.chargeTestOrSaved({
                        ...noCustomer,
                        customerId: "cus_abc",
                    })
                    expect(charge.outcome).to.equal("succeeded")
                    expect(fake.paymentIntentRequests[0]!.customerId).to.equal("cus_abc")
                })
            })
        }

        it("only explicit dev posture with a test key (sk_test_ or rk_test_) is development", async function () {
            for (const key of [TEST_KEY, ["rk", "test", "placeholder0000"].join("_")]) {
                await withEnv({ ...DEV, STRIPE_SECRET_KEY: key }, async () => {
                    const charge = await paymentsService.chargeTestOrSaved({
                        ...testMethod,
                        reference: `dev:${key.slice(0, 2)}`,
                    })
                    expect(charge.outcome).to.equal("succeeded")
                })
            }
        })
    })

    it("validates the reference, amount, currency, ids and metadata before anything is sent", async function () {
        await withEnv(DEV, async () => {
            const base = {
                reference: "k",
                amountMinorUnits: 100,
                currency: "usd",
                paymentMethod: "pm_card_visa",
            }
            for (const bad of [
                { amountMinorUnits: 0 },
                { amountMinorUnits: 10.5 },
                { amountMinorUnits: 100_000_000 },
                { currency: "dollars" },
                { paymentMethod: "tok_visa" },
                { reference: " " },
                { reference: "x".repeat(256) },
                { customerId: "acct_1" },
                { metadata: { "bad key": "x" } },
                { metadata: { spaceboy_reference: "other" } },
            ] as Partial<ServerChargeRequest>[]) {
                await expect(paymentsService.chargeTestOrSaved({ ...base, ...bad })).to.be.rejectedWith(
                    /must|takes|keys/,
                )
            }
            await expect(paymentsService.retrieveCharge("ch_1")).to.be.rejectedWith("pi_")
            expect(fake.paymentIntentRequests).to.have.length(0)
        })
    })
})

describe("StripeApiWrapper PaymentIntents", function () {
    it("creates a confirmed, redirect-free PaymentIntent with Stripe's Idempotency-Key", async function () {
        await withStubbedStripe({ "POST /payment_intents": { status: 200, body: intent } }, async (calls) => {
            const result = await new StripeApiWrapper().createPaymentIntent({
                idempotencyKey: "ride:42",
                amountMinorUnits: 1250,
                currency: "usd",
                paymentMethod: "pm_card_visa",
                customerId: "cus_abc",
                metadata: { rideId: "42" },
            })
            expect(result).to.deep.equal({
                id: "pi_test123",
                status: "succeeded",
                amountMinorUnits: 1250,
                currency: "usd",
                livemode: false,
                latestChargeId: "ch_test123",
                lastErrorCode: null,
                customerId: null,
                metadata: {},
            })
            const body = new URLSearchParams(calls[0]!.body)
            expect(calls[0]!.headers["idempotency-key"]).to.equal("ride:42")
            expect(body.get("confirm")).to.equal("true")
            expect(body.get("amount")).to.equal("1250")
            expect(body.get("automatic_payment_methods[allow_redirects]")).to.equal("never")
            expect(body.get("customer")).to.equal("cus_abc")
            expect(body.get("off_session")).to.equal("true")
            expect(body.get("metadata[rideId]")).to.equal("42")
        })
    })

    it("a card decline returns the PaymentIntent Stripe put in the error", async function () {
        const declined = {
            ...intent,
            status: "requires_payment_method",
            latest_charge: "ch_declined",
            last_payment_error: { code: "card_declined", decline_code: "generic_decline" },
        }
        await withStubbedStripe(
            {
                "POST /payment_intents": {
                    status: 402,
                    body: {
                        error: {
                            code: "card_declined",
                            message: "Your card was declined.",
                            payment_intent: declined,
                        },
                    },
                },
            },
            async () => {
                const result = await new StripeApiWrapper().createPaymentIntent({
                    idempotencyKey: "k",
                    amountMinorUnits: 1250,
                    currency: "usd",
                    paymentMethod: "pm_card_chargeDeclined",
                })
                expect([result.status, result.lastErrorCode]).to.deep.equal([
                    "requires_payment_method",
                    "generic_decline",
                ])
            },
        )
    })

    it("maps Stripe errors to what a caller can act on: only outages and rate limits are UNAVAILABLE", async function () {
        const request = {
            idempotencyKey: "k",
            amountMinorUnits: 1,
            currency: "usd",
            paymentMethod: "pm_card_visa",
        }
        for (const [status, error, code] of [
            [400, { message: "Invalid currency", type: "invalid_request_error" }, "INVALID_ARGUMENT"],
            [
                400,
                { message: "Keys for idempotent requests...", type: "idempotency_error" },
                "FAILED_PRECONDITION",
            ],
            [401, { message: "Invalid API Key" }, "FAILED_PRECONDITION"],
            [429, { message: "Too many requests" }, "UNAVAILABLE"],
            [500, { message: "Internal" }, "UNAVAILABLE"],
        ] as const) {
            await withStubbedStripe({ "POST /payment_intents": { status, body: { error } } }, async () => {
                const failure = await new StripeApiWrapper().createPaymentIntent(request).then(
                    () => undefined,
                    (thrown: unknown) => thrown as RpcError,
                )
                expect(failure?.extensions.code, `${status} ${error.type ?? ""}`).to.equal(code)
                expect(failure?.message).to.contain(`Stripe: ${error.message}`)
            })
        }
    })

    it("no answer from Stripe is UNAVAILABLE and says a retry is safe", async function () {
        // No stubbed reply: the stub throws, as fetch does on a timeout or a dropped connection.
        await withStubbedStripe({}, async () => {
            await expect(
                new StripeApiWrapper().createPaymentIntent({
                    idempotencyKey: "k",
                    amountMinorUnits: 1,
                    currency: "usd",
                    paymentMethod: "pm_card_visa",
                }),
            ).to.be.rejectedWith("Retrying the same call is safe")
        })
    })

    it("searches PaymentIntents by the kernel's metadata", async function () {
        await withStubbedStripe(
            {
                [`GET /payment_intents/search?${new URLSearchParams({ query: "metadata['spaceboy_charge']:'sbc_1:1'", limit: "10" }).toString()}`]:
                    {
                        status: 200,
                        body: { data: [{ ...intent, metadata: { spaceboy_charge: "sbc_1:1" } }] },
                    },
            },
            async () => {
                const found = await new StripeApiWrapper().findPaymentIntentsByMetadata(
                    "spaceboy_charge",
                    "sbc_1:1",
                )
                expect(found.map((f) => f.id)).to.deep.equal(["pi_test123"])
            },
        )
    })

    it("retrieves a PaymentIntent", async function () {
        await withStubbedStripe(
            { "GET /payment_intents/pi_test123": { status: 200, body: intent } },
            async () => {
                const result = await new StripeApiWrapper().retrievePaymentIntent("pi_test123")
                expect(result.status).to.equal("succeeded")
            },
        )
    })
})
