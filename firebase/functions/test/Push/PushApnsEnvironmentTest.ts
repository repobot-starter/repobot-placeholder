import { expect } from "chai"
import { eq } from "drizzle-orm"
import { pushDevicesTable } from "../../src/Data/Push/PushDevice.js"
import { pushDb } from "../../src/Data/PushDatabase.js"
import { apnsOutcomeFor } from "../../src/DependencyWrappers/PushWrapper/ApnsTransport.js"
import { FakePushWrapper, setPushWrapperForTests } from "../../src/DependencyWrappers/PushWrapper/index.js"
import { pushService } from "../../src/Services/Push/index.js"
import { asUser, executeGql, executeGqlAt } from "../Utils/Gql/GqlUtils.js"
import { addDefaults } from "../Utils/TestContext.js"

const registerPushDeviceMutation = `
    mutation RegisterPushDevice($input: RegisterPushDeviceInput!) {
        registerPushDevice(input: $input) { id platform endpoint }
    }
`

/**
 * A debug build run from Xcode gets APNs sandbox device tokens, which only
 * Apple's sandbox gateway accepts: the iPhone says which gateway its token
 * is for when it registers, and each send goes to that one.
 */
describe("Push: per-device APNs environment", function () {
    afterEach(function () {
        setPushWrapperForTests(undefined)
    })

    async function send(userId: string): Promise<FakePushWrapper> {
        const push = new FakePushWrapper()
        setPushWrapperForTests(push)
        await pushService.sendPush({
            toAppUserId: userId,
            templateKey: "activityDigest",
            variables: { pageviews: "1" },
        })
        return push
    }

    it("delivers a sandbox token through the sandbox gateway and a production token through production", async function () {
        await addDefaults(this, ["account", "user"])
        const principal = asUser(this.defaults.user!)
        for (const [endpoint, apnsEnvironment] of [
            ["a1b2c3sandbox", "SANDBOX"],
            ["d4e5f6production", "PRODUCTION"],
        ] as const) {
            await executeGqlAt(
                this.apolloServer,
                registerPushDeviceMutation,
                { input: { platform: "IOS", endpoint, subscriptionJson: "{}", apnsEnvironment } },
                "registerPushDevice",
                principal,
            )
        }
        const push = await send(this.defaults.user!.id)
        const byToken = Object.fromEntries(
            push.sentNotifications.map((sent) => [sent.endpoint, sent.apnsEnvironment]),
        )
        expect(byToken).to.deep.equal({ a1b2c3sandbox: "sandbox", d4e5f6production: "production" })
    })

    it("leaves the gateway to APNS_ENVIRONMENT when the registration does not say, and re-registering updates it", async function () {
        await addDefaults(this, ["account", "user"])
        const principal = asUser(this.defaults.user!)
        const register = async (apnsEnvironment?: string) =>
            await executeGqlAt(
                this.apolloServer,
                registerPushDeviceMutation,
                {
                    input: {
                        platform: "IOS",
                        endpoint: "0a0b0c",
                        subscriptionJson: "{}",
                        ...(apnsEnvironment ? { apnsEnvironment } : {}),
                    },
                },
                "registerPushDevice",
                principal,
            )
        await register()
        expect((await send(this.defaults.user!.id)).sentNotifications[0]!.apnsEnvironment).to.equal(undefined)
        await register("SANDBOX")
        expect((await send(this.defaults.user!.id)).sentNotifications[0]!.apnsEnvironment).to.equal("sandbox")
    })

    it("refuses apnsEnvironment on a non-IOS registration", async function () {
        await addDefaults(this, ["account", "user"])
        const response = await executeGql(
            this.apolloServer,
            registerPushDeviceMutation,
            {
                input: {
                    platform: "ANDROID",
                    endpoint: "fcm-token-1",
                    subscriptionJson: "{}",
                    apnsEnvironment: "SANDBOX",
                },
            },
            asUser(this.defaults.user!),
        )
        if (response.body.kind !== "single") throw new Error("Unexpected incremental response.")
        expect(response.body.singleResult.errors?.[0]?.extensions?.code).to.equal("INVALID_ARGUMENT")
    })

    it("keeps registrations when APNs says DeviceTokenNotForTopic (a wrong bundle ID), and prunes gone tokens", async function () {
        expect(apnsOutcomeFor(400, JSON.stringify({ reason: "DeviceTokenNotForTopic" }))).to.equal(
            "WRONG_TOPIC",
        )
        expect(apnsOutcomeFor(400, JSON.stringify({ reason: "BadDeviceToken" }))).to.equal("TOKEN_GONE")
        expect(apnsOutcomeFor(410, JSON.stringify({ reason: "Unregistered" }))).to.equal("TOKEN_GONE")
        expect(apnsOutcomeFor(400, JSON.stringify({ reason: "BadTopic" }))).to.equal(undefined)
        expect(apnsOutcomeFor(500, "")).to.equal(undefined)

        await addDefaults(this, ["account", "user"])
        const principal = asUser(this.defaults.user!)
        for (const endpoint of ["wrongtopic1", "wrongtopic2", "gone1"]) {
            await executeGqlAt(
                this.apolloServer,
                registerPushDeviceMutation,
                { input: { platform: "IOS", endpoint, subscriptionJson: "{}" } },
                "registerPushDevice",
                principal,
            )
        }
        const push = new FakePushWrapper()
        push.wrongTopicTokens.add("wrongtopic1")
        push.wrongTopicTokens.add("wrongtopic2")
        push.goneEndpoints.add("gone1")
        setPushWrapperForTests(push)
        const handedOff = await pushService.sendPush({
            toAppUserId: this.defaults.user!.id,
            templateKey: "activityDigest",
            variables: { pageviews: "1" },
        })
        expect(handedOff).to.equal(false)
        const left = await pushDb
            .select({ endpoint: pushDevicesTable.endpoint })
            .from(pushDevicesTable)
            .where(eq(pushDevicesTable.userId, this.defaults.user!.id))
        expect(left.map((row) => row.endpoint).sort()).to.deep.equal(["wrongtopic1", "wrongtopic2"])
    })
})
