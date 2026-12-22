import { expect } from "chai"
import { liveService, setLiveTopicsForTests } from "../../src/Services/Live/LiveService.js"
import { liveTopic } from "../../src/Services/Live/LiveTopicRules.js"
import { followTopics, parseFollows } from "../../src/Services/Live/LiveQueryTicket.js"
import { RpcError } from "../../src/Utils/RpcError.js"

/**
 * Table topics (docs/live.md "Tables"): what the ticket accepts and the
 * topics a follow gets. Delivery on committed writes, the claim and
 * admission through GET routes: test/Committed/LiveTablesSpec.ts.
 */
describe("Live table topics", function () {
    beforeEach(function () {
        setLiveTopicsForTests({ rides: liveTopic.table("rides"), board: liveTopic.stateless() })
    })

    afterEach(function () {
        setLiveTopicsForTests(undefined)
    })

    it("gives a row follow its row topics and the bulk topic, and a list the table topic", function () {
        expect(followTopics({ path: "/api/rides/r1", on: "rides", ids: ["r1", "r2"] })).to.deep.equal([
            "rides:r:r1",
            "rides:r:r2",
            "rides:b",
        ])
        expect(followTopics({ path: "/api/rides", on: "rides" })).to.deep.equal(["rides:t"])
    })

    it("accepts site paths of declared tables only, with up to 20 well-formed ids", function () {
        expect(
            parseFollows({ follows: [{ path: "/api/rides/r1", on: "rides", ids: ["r1", "r1"] }] }),
        ).to.deep.equal([{ path: "/api/rides/r1", on: "rides", ids: ["r1"] }])
        const refused = (body: unknown): string | undefined => {
            try {
                parseFollows(body)
                return undefined
            } catch (error) {
                return error instanceof RpcError ? error.status : "other"
            }
        }
        expect(refused({ follows: [{ path: "/api/x", on: "board" }] })).to.equal("INVALID_ARGUMENT")
        // Only the table's declared routes (default /api/<table>) may follow it.
        expect(refused({ follows: [{ path: "/api/health", on: "rides" }] })).to.equal("INVALID_ARGUMENT")
        expect(refused({ follows: [{ path: "/api/ridesX/1", on: "rides" }] })).to.equal("INVALID_ARGUMENT")
        expect(parseFollows({ follows: [{ path: "/api/rides?status=open", on: "rides" }] })).to.have.length(1)
        expect(refused({ follows: [{ path: "//evil.example/x", on: "rides" }] })).to.equal("INVALID_ARGUMENT")
        expect(refused({ follows: [{ path: "/api/../x", on: "rides" }] })).to.equal("INVALID_ARGUMENT")
        expect(refused({ follows: [{ path: "/api/_live/ticket", on: "rides" }] })).to.equal(
            "INVALID_ARGUMENT",
        )
        expect(
            refused({
                follows: [
                    { path: "/api/rides/x", on: "rides", ids: Array.from({ length: 21 }, (_, n) => `r${n}`) },
                ],
            }),
        ).to.equal("INVALID_ARGUMENT")
        expect(
            refused({ follows: Array.from({ length: 21 }, () => ({ path: "/api/rides", on: "rides" })) }),
        ).to.equal("INVALID_ARGUMENT")
    })

    it("keeps table topics out of liveTicket and the publish calls: their table publishes them", async function () {
        await expect(liveService.publish({ key: "rides" })).to.be.rejectedWith(/table topic/)
        await expect(liveService.publishData({ key: "rides" }, { a: 1 })).to.be.rejectedWith(/table topic/)
    })
})
