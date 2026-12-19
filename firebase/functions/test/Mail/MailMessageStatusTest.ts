import { expect } from "chai"
import * as sinon from "sinon"
import {
    deliveryOf,
    FakeMailWrapper,
    FetchLike,
    GatewayMailWrapper,
    setMailWrapperForTests,
} from "../../src/DependencyWrappers/MailWrapper/index.js"
import { mailService } from "../../src/Services/Mail/index.js"

const API_URL = "https://mail.platform.example/api"
const mail = { toEmail: "buyer@example.test", subject: "Your receipt", html: "<p>Thanks</p>" }
const receipt = {
    toEmail: "buyer@example.test",
    templateKey: "purchaseReceipt" as const,
    variables: { productName: "Film", amountLabel: "$9.00", orderReference: "WR-2" },
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

/** A fake gateway: POST /send answers `mmg_1`; GET /sends answers `status(query)`. Calls recorded with their query. */
function gateway(
    status: (query: URLSearchParams) => Record<string, unknown>,
    send?: (init: RequestInit) => Promise<Response>,
): {
    fetchImpl: FetchLike
    calls: string[]
    keys: string[]
} {
    const calls: string[] = []
    const keys: string[] = []
    const fetchImpl: FetchLike = async (input, init) => {
        const url = new URL(input)
        const path = url.pathname.replace(/^\/api/, "")
        calls.push(`${init.method} ${path}${url.search}`)
        if (init.method === "POST" && path === "/send") {
            keys.push((JSON.parse(String(init.body)) as { idempotencyKey: string }).idempotencyKey)
            return send ? send(init) : json(200, { id: "mmg_1", state: "sent", reason: null, message: null })
        }
        return json(200, status(url.searchParams))
    }
    return { fetchImpl, calls, keys }
}

function wrapperFor(fetchImpl: FetchLike): GatewayMailWrapper {
    return new GatewayMailWrapper({
        apiUrl: API_URL,
        token: "mtk_test",
        fetchImpl,
        timeoutMs: 100,
        statusTimeoutMs: 100,
    })
}

describe("Mail: every send says which message it was, and an app can read what became of it (bounces included)", function () {
    afterEach(function () {
        setMailWrapperForTests(undefined)
        sinon.restore()
    })

    it("GatewayMailWrapper: a send returns the gateway's id and the key it went under (made when none is given)", async function () {
        const fake = gateway(() => ({}))
        const wrapper = wrapperFor(fake.fetchImpl)
        expect(await wrapper.sendMailWithReceipt({ ...mail, idempotencyKey: "receipt:1" })).to.deep.equal({
            delivery: "delivered",
            id: "mmg_1",
            idempotencyKey: "receipt:1",
        })
        const made = await wrapper.sendMailWithReceipt(mail)
        expect(made.idempotencyKey).to.match(/^kernel:/)
        expect(fake.keys).to.deep.equal(["receipt:1", made.idempotencyKey])
        expect(await wrapper.sendMail(mail)).to.equal("delivered")
    })

    it("GatewayMailWrapper: looks a send up by id or key, and takes the gateway's delivery word", async function () {
        const fake = gateway((query) => ({
            status: "delivered",
            delivery: "bounced",
            id: query.get("id") ?? "mmg_1",
            idempotencyKey: "receipt:1",
            state: "bounced",
            reason: null,
            message: "Mailbox does not exist",
        }))
        const wrapper = wrapperFor(fake.fetchImpl)
        expect((await wrapper.sendStatus({ id: "mmg_1" })).delivery).to.equal("bounced")
        expect((await wrapper.sendStatus("receipt:1")).delivery).to.equal("bounced")
        expect(fake.calls).to.deep.equal(["GET /sends?id=mmg_1", "GET /sends?idempotencyKey=receipt%3A1"])
    })

    it("deliveryOf: works the word out from status, state and reason when an older gateway gives none", function () {
        const of = (status: string, state: string | null = null, reason: string | null = null): string =>
            deliveryOf({ status: status as "delivered", state, reason })
        expect(of("accepted")).to.equal("queued")
        expect(of("delivered", "sent")).to.equal("sent")
        expect(of("delivered", "redirected")).to.equal("sent")
        expect(of("delivered", "delayed")).to.equal("sent")
        expect(of("delivered", "delivered")).to.equal("delivered")
        expect(of("delivered", "bounced")).to.equal("bounced")
        expect(of("delivered", "complained")).to.equal("complained")
        expect(of("refused", "refused", "recipient_suppressed")).to.equal("suppressed")
        expect(of("refused", "refused", "daily_cap_reached")).to.equal("refused")
        expect(of("held", "held", "mode_held")).to.equal("held")
        expect(of("failed", "failed", "provider_error")).to.equal("failed")
        expect(of("unknown")).to.equal("unknown")
        // The gateway's own word wins; nonsense is ignored.
        expect(
            deliveryOf({ status: "delivered", state: "sent", reason: null, delivery: "complained" }),
        ).to.equal("complained")
        expect(
            deliveryOf({ status: "delivered", state: "sent", reason: null, delivery: "exploded" }),
        ).to.equal("sent")
    })

    it("MailService: sendTemplatedMailResult gives outcome, id and key; status(id) and status(key) say bounced, final", async function () {
        const fake = gateway((query) => ({
            status: "delivered",
            id: "mmg_1",
            idempotencyKey: query.get("idempotencyKey") ?? "receipt:WR-2",
            state: "bounced",
            reason: null,
            message: "Mailbox does not exist",
        }))
        setMailWrapperForTests(wrapperFor(fake.fetchImpl))
        const sent = await mailService.sendTemplatedMailResult({ ...receipt, idempotencyKey: "receipt:WR-2" })
        expect(sent).to.deep.equal({
            outcome: "sent",
            id: "mmg_1",
            idempotencyKey: "receipt:WR-2",
            reason: null,
        })

        const byId = await mailService.status(sent.id!)
        expect(byId).to.deep.include({
            delivery: "bounced",
            final: true,
            id: "mmg_1",
            message: "Mailbox does not exist",
        })
        const byKey = await mailService.status(sent.idempotencyKey)
        expect(byKey?.delivery).to.equal("bounced")
        expect(fake.calls.slice(1)).to.deep.equal([
            "GET /sends?id=mmg_1",
            "GET /sends?idempotencyKey=receipt%3AWR-2",
        ])
    })

    it("MailService: a timed-out send is unconfirmed with its key (no id), never a refusal; the key settles it later", async function () {
        const fake = gateway(
            () => ({
                status: "unknown",
                id: null,
                idempotencyKey: null,
                state: null,
                reason: null,
                message: null,
            }),
            (init) =>
                new Promise((_resolve, reject) =>
                    init.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
                ),
        )
        setMailWrapperForTests(wrapperFor(fake.fetchImpl))
        sinon.stub(console, "warn")
        const sent = await mailService.sendTemplatedMailResult(receipt)
        expect(sent.outcome).to.equal("unconfirmed")
        expect(sent.id).to.equal(null)
        expect(sent.reason).to.equal(null)
        expect(sent.idempotencyKey).to.match(/^kernel:/)
        expect(fake.keys).to.deep.equal([sent.idempotencyKey])
        expect((await mailService.status(sent.idempotencyKey))?.delivery).to.equal("unknown")
    })

    it("MailService: a refusal carries the gateway's reason, and a suppressed address reads suppressed", async function () {
        const fake = gateway(
            () => ({
                status: "refused",
                id: "mmg_2",
                idempotencyKey: "k",
                state: "refused",
                reason: "recipient_suppressed",
                message: null,
            }),
            async () =>
                json(200, {
                    id: "mmg_2",
                    state: "refused",
                    reason: "recipient_suppressed",
                    message: "Suppressed.",
                }),
        )
        setMailWrapperForTests(wrapperFor(fake.fetchImpl))
        sinon.stub(console, "warn")
        const sent = await mailService.sendTemplatedMailResult({ ...receipt, idempotencyKey: "k" })
        expect(sent).to.deep.include({
            outcome: "not_sent",
            reason: "recipient_suppressed",
            idempotencyKey: "k",
        })
        expect(await mailService.status("k")).to.deep.include({ delivery: "suppressed", final: true })
    })

    it("the fake: ids, lookups and a provider report a test can set", async function () {
        const fakeMail = new FakeMailWrapper()
        setMailWrapperForTests(fakeMail)
        const first = await mailService.sendTemplatedMailResult({ ...receipt, idempotencyKey: "receipt:f1" })
        expect(first).to.deep.include({ outcome: "sent", idempotencyKey: "receipt:f1" })
        expect(first.id).to.match(/^mmg_/)
        expect(await mailService.status(first.id!)).to.deep.include({ delivery: "sent", final: false })

        fakeMail.setDelivery(first.id!, "bounced")
        expect(await mailService.status("receipt:f1")).to.deep.include({
            delivery: "bounced",
            final: true,
            id: first.id,
        })
        // A repeat of the key is answered with the first message, not sent again.
        const again = await mailService.sendTemplatedMailResult({ ...receipt, idempotencyKey: "receipt:f1" })
        expect(again.id).to.equal(first.id)
        expect(fakeMail.sentMessages).to.have.length(1)
        expect((await mailService.status("mmg_nothing"))?.delivery).to.equal("unknown")
    })

    it("SMTP has no lookup: status is undefined, and the result still carries the key", async function () {
        setMailWrapperForTests({ isConfigured: () => true, sendMail: async () => undefined })
        const sent = await mailService.sendTemplatedMailResult(receipt)
        expect(sent).to.deep.include({ outcome: "sent", id: null })
        expect(await mailService.status(sent.idempotencyKey)).to.equal(undefined)
    })
})
