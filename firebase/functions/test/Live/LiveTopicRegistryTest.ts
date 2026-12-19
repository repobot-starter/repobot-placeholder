import { expect } from "chai"
import { liveRegistryProblems, liveTopic, LiveTopicRegistry } from "../../src/Services/Live/LiveTopicRules.js"
import { liveTopics } from "../../src/Services/Live/LiveTopics.js"

/**
 * The guard for live topics, like RootFieldAuthorizationTest for GraphQL
 * fields: every declared topic is well-formed, and the topics that send data
 * to everyone (publicField) or to every signed-in user (workspaceShared) are
 * pinned here (with memberOnly topics declared { data: true }), so opening
 * one is a deliberate change to this test too.
 */
describe("Live topic registry", function () {
    it("declares only well-formed topics", function () {
        expect(liveRegistryProblems(liveTopics)).to.deep.equal([])
    })

    it("pins the topics anyone or every signed-in user may follow", function () {
        const appWide = Object.entries(liveTopics)
            .filter(
                ([, rule]) =>
                    rule.kind === "publicField" || rule.kind === "workspaceShared" || rule.data === true,
            )
            .map(([key, rule]) => `${rule.kind}${rule.data === true ? "+data" : ""}:${key}`)
            .sort()
        expect(appWide).to.deep.equal([])
    })

    it("catches malformed declarations", function () {
        const check = async () => true
        const broken: LiveTopicRegistry = {
            "Bad:Key": liveTopic.ownData(),
            noCheck: { kind: "memberOnly", guests: false, note: "no check" },
            strayCheck: { kind: "ownData", guests: false, note: "a check it ignores", check },
            silent: liveTopic.workspaceShared(" "),
            guestOperators: { kind: "operatorOnly", guests: true, note: "never" },
            strayData: { kind: "accountData", guests: false, note: "data on a team topic", data: true },
        }
        expect(liveRegistryProblems(broken)).to.have.length(6)
    })
})
