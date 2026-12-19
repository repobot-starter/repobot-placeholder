import type { AddressInfo } from "node:net"
import { expect } from "chai"
import { and, eq, inArray, isNull } from "drizzle-orm"
import { decodeJwt } from "jose"
import { buildAuthExpressApp } from "../../src/CloudFunctions/Auth.js"
import { authEmailCodesTable } from "../../src/Data/Identity/AuthEmailCode.js"
import { authIdentitiesTable } from "../../src/Data/Identity/AuthIdentity.js"
import { authSessionsTable } from "../../src/Data/Identity/AuthSession.js"
import { identityDb } from "../../src/Data/IdentityDatabase.js"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import {
    AuthResult,
    AuthSession,
    builtinAuthService,
    PasswordChangeRefusedError,
} from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { totpCode } from "../../src/Services/Identity/BuiltinAuth/Totp.js"
import { resetTokenVerifierForTests } from "../../src/Services/Identity/TokenVerifier.js"
import { randomEmail } from "../Utils/Factories/RandomValues.js"

const SITE_URL = "https://app.example.test"
const ELEVEN_MINUTES_MS = 11 * 60 * 1000

function codeFromEmail(mail: FakeMailWrapper, email: string): string {
    const match = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)
    return match![1]
}

function sessionOf(result: AuthResult): AuthSession {
    if (result.kind !== "session") {
        throw new Error("expected a session")
    }
    return result.session
}

/** The session's id: the `sid` claim of its access JWT. */
function sidOf(session: AuthSession): string {
    return decodeJwt(session.accessToken).sid as string
}

/**
 * A session alone must not set or change the password: a stolen session
 * would otherwise become a lasting credential. Changing needs the current
 * password (or a reset by email made by the same session); a first password
 * needs the caller's own session to have signed in within 10 minutes. Then
 * every other session ends and the owner is emailed.
 */
describe("BuiltinAuth password step-up", function () {
    let mail: FakeMailWrapper
    const originalJwtSecret = process.env.AUTH_JWT_SECRET
    const originalMethods = process.env.AUTH_METHODS
    const originalMode = process.env.AUTH_MODE
    const originalBase = process.env.APP_BASE_URL

    beforeEach(function () {
        process.env.AUTH_JWT_SECRET = "aa".repeat(32)
        process.env.AUTH_METHODS = "email-code,password"
        process.env.AUTH_MODE = "builtin"
        resetTokenVerifierForTests()
        mail = new FakeMailWrapper()
        setMailWrapperForTests(mail)
    })

    afterEach(function () {
        process.env.AUTH_JWT_SECRET = originalJwtSecret
        if (originalMethods === undefined) delete process.env.AUTH_METHODS
        else process.env.AUTH_METHODS = originalMethods
        if (originalMode === undefined) delete process.env.AUTH_MODE
        else process.env.AUTH_MODE = originalMode
        if (originalBase === undefined) delete process.env.APP_BASE_URL
        else process.env.APP_BASE_URL = originalBase
        resetTokenVerifierForTests()
        setMailWrapperForTests(undefined)
    })

    async function identityByEmail(email: string) {
        const [identity] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable.email, email))
        return identity
    }

    /** Backdates the address's code rows past the one-email-per-minute throttle. */
    async function pastTheSendThrottle(email: string): Promise<void> {
        await identityDb
            .update(authEmailCodesTable)
            .set({ rowCreatedAt: new Date(Date.now() - 2 * 60 * 1000) })
            .where(eq(authEmailCodesTable.email, email))
    }

    async function codeSignIn(email: string): Promise<AuthResult> {
        await pastTheSendThrottle(email)
        await builtinAuthService.sendSignInCode(email, SITE_URL)
        return await builtinAuthService.verifyEmailCode({
            email,
            code: codeFromEmail(mail, email),
            purposes: ["SIGN_IN"],
        })
    }

    async function recover(email: string): Promise<AuthResult> {
        await pastTheSendThrottle(email)
        await builtinAuthService.sendRecoveryCode(email, SITE_URL)
        return await builtinAuthService.verifyEmailCode({
            email,
            code: codeFromEmail(mail, email),
            purposes: ["RECOVERY"],
        })
    }

    /** An email-code account (no password); returns its session and identity id. */
    async function codeUser(): Promise<{ email: string; authSubject: string; session: AuthSession }> {
        const email = randomEmail()
        const session = sessionOf(await codeSignIn(email))
        return { email, authSubject: (await identityByEmail(email)).id, session }
    }

    /** A password account: code sign-in, then a first password set from that session. */
    async function passwordUser(password = "the-original-password") {
        const user = await codeUser()
        await builtinAuthService.updatePassword(user.authSubject, password, {
            sessionId: sidOf(user.session),
        })
        return user
    }

    /** The session was taken long ago: its sign-in is past the 10-minute window. */
    async function staleSession(session: AuthSession): Promise<void> {
        await identityDb
            .update(authSessionsTable)
            .set({ signedInAt: new Date(Date.now() - ELEVEN_MINUTES_MS) })
            .where(eq(authSessionsTable.id, sidOf(session)))
    }

    async function expectRefused(promise: Promise<unknown>, reason: string): Promise<void> {
        const error = await promise.then(
            () => undefined,
            (caught: unknown) => caught,
        )
        expect(error, "expected a refusal").to.be.instanceOf(PasswordChangeRefusedError)
        expect((error as PasswordChangeRefusedError).reason).to.equal(reason)
    }

    async function signsInWith(email: string, password: string): Promise<boolean> {
        try {
            return (await builtinAuthService.signInWithPassword({ email, password })).kind === "session"
        } catch {
            return false
        }
    }

    async function refreshes(session: AuthSession): Promise<boolean> {
        try {
            await builtinAuthService.refreshSession(session.refreshToken)
            return true
        } catch {
            return false
        }
    }

    describe("changing an existing password", function () {
        it("refuses a session alone, even right after sign-in (the stolen-session case)", async function () {
            const victim = await passwordUser()
            const sessionId = sidOf(victim.session)
            await expectRefused(
                builtinAuthService.updatePassword(victim.authSubject, "attacker-chosen-password", {
                    sessionId,
                }),
                "current_password_required",
            )
            await staleSession(victim.session)
            await expectRefused(
                builtinAuthService.updatePassword(victim.authSubject, "attacker-chosen-password", {
                    sessionId,
                }),
                "current_password_required",
            )
            expect(await signsInWith(victim.email, "attacker-chosen-password")).to.equal(false)
            expect(await signsInWith(victim.email, "the-original-password")).to.equal(true)
        })

        it("refuses a wrong current password and counts it toward the sign-in lockout", async function () {
            const user = await passwordUser()
            const sessionId = sidOf(user.session)
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                    currentPassword: "a-wrong-guess",
                    sessionId,
                }),
                "current_password_incorrect",
            )
            expect((await identityByEmail(user.email)).failedPasswordAttempts).to.equal(1)

            await identityDb
                .update(authIdentitiesTable)
                .set({ failedPasswordAttempts: 9 })
                .where(eq(authIdentitiesTable.id, user.authSubject))
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                    currentPassword: "a-wrong-guess",
                    sessionId,
                }),
                "current_password_incorrect",
            )
            // Locked: even the right password is not checked now.
            await expect(
                builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                    currentPassword: "the-original-password",
                    sessionId,
                }),
            ).to.be.rejectedWith("Too many failed password attempts")
            expect(await signsInWith(user.email, "a-new-password")).to.equal(false)
        })

        it("accepts the current password however old the sign-in, signs out every other session and keeps the caller's", async function () {
            const user = await passwordUser()
            const otherDevice = sessionOf(await codeSignIn(user.email))
            await staleSession(user.session)
            await builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                currentPassword: "the-original-password",
                sessionId: sidOf(user.session),
            })
            expect(await signsInWith(user.email, "a-new-password")).to.equal(true)
            expect(await signsInWith(user.email, "the-original-password")).to.equal(false)
            expect(await refreshes(otherDevice)).to.equal(false)
            expect(await refreshes(user.session)).to.equal(true)
        })

        it("is not unlocked by a recent email-code sign-in (only a reset by email is)", async function () {
            const user = await passwordUser()
            const fresh = sessionOf(await codeSignIn(user.email))
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                    sessionId: sidOf(fresh),
                }),
                "current_password_required",
            )
        })

        it("emails the owner, without the password", async function () {
            process.env.APP_BASE_URL = SITE_URL
            const user = await passwordUser()
            const notice = mail.lastMessageTo(user.email)!
            expect(notice.subject).to.contain("password was set")
            await builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                currentPassword: "the-original-password",
                sessionId: sidOf(user.session),
            })
            const changed = mail.lastMessageTo(user.email)!
            expect(changed.subject).to.contain("password was changed")
            expect(changed.html).to.contain(`${SITE_URL}/forgot-password`)
            expect(changed.html).not.to.contain("a-new-password")
            expect(changed.text ?? "").not.to.contain("a-new-password")
        })
    })

    describe("password reset by email", function () {
        it("sets a new password from the reset's own session, once", async function () {
            const user = await passwordUser()
            const otherDevice = sessionOf(await codeSignIn(user.email))
            const reset = sessionOf(await recover(user.email))
            await builtinAuthService.updatePassword(user.authSubject, "the-reset-password", {
                sessionId: sidOf(reset),
            })
            expect(await signsInWith(user.email, "the-reset-password")).to.equal(true)
            expect(await refreshes(otherDevice)).to.equal(false)
            expect(await refreshes(reset)).to.equal(true)

            // The reset is spent: a second write needs the current password.
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "another-password", {
                    sessionId: sidOf(reset),
                }),
                "current_password_required",
            )
        })

        it("cannot be spent by another session (a thief racing the owner's reset)", async function () {
            const user = await passwordUser()
            const stolen = user.session
            const reset = sessionOf(await recover(user.email))
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "attacker-chosen-password", {
                    sessionId: sidOf(stolen),
                }),
                "current_password_required",
            )
            // The owner's reset is untouched and still works.
            await builtinAuthService.updatePassword(user.authSubject, "the-reset-password", {
                sessionId: sidOf(reset),
            })
            expect(await signsInWith(user.email, "the-reset-password")).to.equal(true)
            expect(await refreshes(stolen)).to.equal(false)
        })

        it("expires 10 minutes after the reset's sign-in", async function () {
            const user = await passwordUser()
            const reset = sessionOf(await recover(user.email))
            await staleSession(reset)
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "the-reset-password", {
                    sessionId: sidOf(reset),
                }),
                "current_password_required",
            )
        })

        it("carries through two-factor: the session issued after the code is the reset's", async function () {
            const user = await passwordUser()
            const enrollment = await builtinAuthService.enrollMfa(user.authSubject)
            await builtinAuthService.confirmMfa(user.authSubject, totpCode(enrollment.secret))
            const challenge = await recover(user.email)
            expect(challenge.kind).to.equal("mfaChallenge")
            if (challenge.kind !== "mfaChallenge") return
            const reset = await builtinAuthService.verifyMfaChallenge(
                challenge.challengeToken,
                totpCode(enrollment.secret),
            )
            await builtinAuthService.updatePassword(user.authSubject, "the-reset-password", {
                sessionId: sidOf(reset),
            })
            expect(
                (
                    await builtinAuthService.signInWithPassword({
                        email: user.email,
                        password: "the-reset-password",
                    })
                ).kind,
            ).to.equal("mfaChallenge")
        })

        it("keeps working for a project route that passes no session (account-wide rules)", async function () {
            const user = await passwordUser()
            const reset = sessionOf(await recover(user.email))
            await builtinAuthService.updatePassword(user.authSubject, "the-reset-password")
            expect(await signsInWith(user.email, "the-reset-password")).to.equal(true)
            // With no session to keep, every session ends.
            expect(await refreshes(reset)).to.equal(false)
        })
    })

    describe("setting a first password (email-code account)", function () {
        it("is allowed within 10 minutes of this session's sign-in", async function () {
            const user = await codeUser()
            await builtinAuthService.updatePassword(user.authSubject, "a-first-password", {
                sessionId: sidOf(user.session),
            })
            expect(await signsInWith(user.email, "a-first-password")).to.equal(true)
        })

        it("refuses a stale stolen session even inside the owner's fresh sign-in window", async function () {
            const user = await codeUser()
            const stolen = user.session
            await staleSession(stolen)
            // The owner signs in again on another device.
            const owner = sessionOf(await codeSignIn(user.email))
            expect(await builtinAuthService.passwordStatus(user.authSubject, sidOf(stolen))).to.deep.equal({
                hasPassword: false,
                recentSignIn: false,
            })
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "attacker-chosen-password", {
                    sessionId: sidOf(stolen),
                }),
                "recent_sign_in_required",
            )
            // A current password is no way around it: there is none.
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "attacker-chosen-password", {
                    currentPassword: "anything-at-all",
                    sessionId: sidOf(stolen),
                }),
                "recent_sign_in_required",
            )
            expect((await identityByEmail(user.email)).passwordHash).to.equal(null)

            expect(
                (await builtinAuthService.passwordStatus(user.authSubject, sidOf(owner))).recentSignIn,
            ).to.equal(true)
            await builtinAuthService.updatePassword(user.authSubject, "a-first-password", {
                sessionId: sidOf(owner),
            })
            expect(await signsInWith(user.email, "a-first-password")).to.equal(true)
            // Setting a first password also ends the other sessions.
            expect(await refreshes(stolen)).to.equal(false)
            expect(await refreshes(owner)).to.equal(true)
        })

        it("is not opened by a sign-in still waiting for its second factor", async function () {
            const user = await codeUser()
            const enrollment = await builtinAuthService.enrollMfa(user.authSubject)
            await builtinAuthService.confirmMfa(user.authSubject, totpCode(enrollment.secret))
            const stolen = user.session
            await staleSession(stolen)
            const sessionsBefore = await identityDb
                .select()
                .from(authSessionsTable)
                .where(eq(authSessionsTable.authSubject, user.authSubject))

            // A mailbox-only attacker passes the first factor, not the second.
            const pending = await codeSignIn(user.email)
            expect(pending.kind).to.equal("mfaChallenge")
            const sessionsAfter = await identityDb
                .select()
                .from(authSessionsTable)
                .where(eq(authSessionsTable.authSubject, user.authSubject))
            expect(sessionsAfter.length).to.equal(sessionsBefore.length)
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "attacker-chosen-password", {
                    sessionId: sidOf(stolen),
                }),
                "recent_sign_in_required",
            )
        })

        it("refuses a session without a sid (minted before sessions were recorded)", async function () {
            const user = await codeUser()
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "a-first-password", { sessionId: null }),
                "recent_sign_in_required",
            )
        })
    })

    describe("an ended session", function () {
        it("is never recent, even inside its 10 minutes", async function () {
            const user = await codeUser()
            await builtinAuthService.signOut(user.session.refreshToken)
            expect(
                (await builtinAuthService.passwordStatus(user.authSubject, sidOf(user.session))).recentSignIn,
            ).to.equal(false)
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "a-first-password", {
                    sessionId: sidOf(user.session),
                }),
                "recent_sign_in_required",
            )
        })

        it("cannot spend its reset once revoked", async function () {
            const user = await passwordUser()
            const reset = sessionOf(await recover(user.email))
            // The owner changes the password from another session, which
            // signs the reset's session out.
            const other = sessionOf(await codeSignIn(user.email))
            await builtinAuthService.updatePassword(user.authSubject, "a-new-password", {
                currentPassword: "the-original-password",
                sessionId: sidOf(other),
            })
            await expectRefused(
                builtinAuthService.updatePassword(user.authSubject, "attacker-chosen-password", {
                    sessionId: sidOf(reset),
                }),
                "current_password_required",
            )
            expect(await signsInWith(user.email, "a-new-password")).to.equal(true)
        })
    })

    describe("sessions", function () {
        it("are purged by the hourly email-code job once older than a refresh token lives", async function () {
            const stale = await codeUser()
            const fresh = await codeUser()
            await identityDb
                .update(authSessionsTable)
                .set({ rowUpdatedAt: new Date(Date.now() - 61 * 24 * 60 * 60 * 1000) })
                .where(eq(authSessionsTable.id, sidOf(stale.session)))
            await builtinAuthService.purgeExpiredEmailCodes()
            const remaining = await identityDb
                .select({ id: authSessionsTable.id })
                .from(authSessionsTable)
                .where(inArray(authSessionsTable.id, [sidOf(stale.session), sidOf(fresh.session)]))
            expect(remaining.map((row) => row.id)).to.deep.equal([sidOf(fresh.session)])
        })

        it("records a sign-in once, and a refresh only moves the newest refresh token", async function () {
            const user = await codeUser()
            const [before] = await identityDb
                .select()
                .from(authSessionsTable)
                .where(eq(authSessionsTable.id, sidOf(user.session)))
            const rotated = await builtinAuthService.refreshSession(user.session.refreshToken)
            expect(sidOf(rotated)).to.equal(sidOf(user.session))
            const [after] = await identityDb
                .select()
                .from(authSessionsTable)
                .where(eq(authSessionsTable.id, sidOf(user.session)))
            expect(after.signedInAt!.getTime()).to.equal(before.signedInAt!.getTime())
            expect(after.refreshTokenHash).not.to.equal(before.refreshTokenHash)
            const live = await identityDb
                .select()
                .from(authSessionsTable)
                .where(
                    and(
                        eq(authSessionsTable.authSubject, user.authSubject),
                        isNull(authSessionsTable.passwordResetUsedAt),
                    ),
                )
            expect(live.length).to.equal(1)
        })
    })

    describe("the auth API", function () {
        async function withServer<T>(run: (port: number) => Promise<T>): Promise<T> {
            const server = buildAuthExpressApp().listen(0)
            try {
                return await run((server.address() as AddressInfo).port)
            } finally {
                server.close()
            }
        }

        async function call(port: number, method: string, path: string, token: string, body?: unknown) {
            const response = await fetch(`http://127.0.0.1:${port}${path}`, {
                method,
                headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
                body: body === undefined ? undefined : JSON.stringify(body),
            })
            return {
                status: response.status,
                body: (await response.json()) as {
                    error?: { code?: string; reason?: string }
                    has_password?: boolean
                    recent_sign_in?: boolean
                },
            }
        }

        it("refuses a stolen session with a reason the app can act on", async function () {
            const victim = await passwordUser()
            await withServer(async (port) => {
                const changed = await call(port, "POST", "/password", victim.session.accessToken, {
                    password: "attacker-chosen-password",
                })
                expect(changed.status).to.equal(409)
                expect(changed.body.error).to.include({
                    code: "FAILED_PRECONDITION",
                    reason: "current_password_required",
                })

                const wrong = await call(port, "POST", "/password", victim.session.accessToken, {
                    password: "attacker-chosen-password",
                    current_password: "a-guess",
                })
                expect(wrong.status).to.equal(403)
                expect(wrong.body.error?.reason).to.equal("current_password_incorrect")

                const right = await call(port, "POST", "/password", victim.session.accessToken, {
                    password: "a-new-password",
                    current_password: "the-original-password",
                })
                expect(right.status).to.equal(200)
            })
            // The route passed the caller's session: it stays signed in.
            expect(await refreshes(victim.session)).to.equal(true)
        })

        it("judges recency by the caller's session, not the account", async function () {
            const user = await codeUser()
            const stolen = user.session
            await staleSession(stolen)
            const owner = sessionOf(await codeSignIn(user.email))
            await withServer(async (port) => {
                const status = await call(port, "GET", "/password/status", stolen.accessToken)
                expect(status.body).to.deep.equal({ has_password: false, recent_sign_in: false })
                const refused = await call(port, "POST", "/password", stolen.accessToken, {
                    password: "attacker-chosen-password",
                })
                expect(refused.status).to.equal(409)
                expect(refused.body.error?.reason).to.equal("recent_sign_in_required")

                const ownStatus = await call(port, "GET", "/password/status", owner.accessToken)
                expect(ownStatus.body.recent_sign_in).to.equal(true)
            })
        })
    })
})
