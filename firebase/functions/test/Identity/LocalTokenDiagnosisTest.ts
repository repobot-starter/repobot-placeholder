import { expect } from "chai"
import { SignJWT } from "jose"
import { LocalTokenVerifier } from "../../src/Services/Identity/TokenVerifier.js"

// Every refused local token used to read the same "Invalid local auth
// token." — a tester's iOS app showed it with no hint of which of several
// causes it was. Each case below is one cause; the message must name it and
// say what to do (no dead ends), and must never echo the token.
describe("LocalTokenVerifier names why a token was refused", function () {
    const otherSecret = Buffer.from("cd".repeat(32), "hex")
    const localSecret = () => Buffer.from(process.env.LOCAL_AUTH_SECRET!, "hex")

    async function refusal(token: string): Promise<string> {
        try {
            await new LocalTokenVerifier().verify(token)
        } catch (error) {
            const message = (error as Error).message
            expect(message).to.match(/^Invalid local auth token: /)
            expect(message).to.contain("Sign out and sign in again")
            expect(message).not.to.contain(token)
            return message
        }
        throw new Error("expected the token to be refused")
    }

    it("a dev token signed with another LOCAL_AUTH_SECRET (bootstrap:env rotated it)", async function () {
        const token = await new SignJWT({ email: "dev@local.test" })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("repobot-base-local")
            .setSubject("local-dev-user")
            .setIssuedAt()
            .setExpirationTime("365d")
            .sign(otherSecret)
        const message = await refusal(token)
        expect(message).to.contain("[reason: different_local_secret]")
        expect(message).to.contain("rebuild the Sandbox")
    })

    it("a `spaceboy app signin --persona` token aimed at the local server", async function () {
        const token = await new SignJWT({
            email: "customer@dog-doobies.dev.spaceboy.test",
            test_session: true,
            persona: "customer",
        })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("spaceboy-test-session")
            .setAudience("dog-doobies")
            .setSubject("test-customer")
            .setIssuedAt()
            .setExpirationTime("15m")
            .sign(otherSecret)
        const message = await refusal(token)
        expect(message).to.contain("[reason: test_session_for_deployed_environment]")
        expect(message).to.contain('"dog-doobies"')
        expect(message).to.contain("spaceboy url")
    })

    it("a deployed sign-in token restored after the app was pointed at the local server", async function () {
        const token = await new SignJWT({ email: "someone@example.test" })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("builtin-auth")
            .setSubject("user-1")
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(otherSecret)
        expect(await refusal(token)).to.contain("[reason: deployed_sign_in_token]")
    })

    it("an expired token signed with this server's own secret", async function () {
        const issuedAt = Math.floor(Date.now() / 1000) - 7200
        const token = await new SignJWT({ email: "customer@x.dev.spaceboy.test", test_session: true })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("spaceboy-test-session")
            .setSubject("test-customer")
            .setIssuedAt(issuedAt)
            .setExpirationTime(issuedAt + 900)
            .sign(localSecret())
        const message = await refusal(token)
        expect(message).to.contain("[reason: expired]")
        expect(message).to.contain(new Date((issuedAt + 900) * 1000).toISOString())
        expect(message).to.contain("no refresh token")
    })

    it("a bearer value that is not a JWT", async function () {
        expect(await refusal("not-a-jwt")).to.contain("[reason: malformed]")
    })
})
