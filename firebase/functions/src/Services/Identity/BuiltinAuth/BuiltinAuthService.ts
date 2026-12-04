import crypto from "node:crypto"
import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm"
import { jwtVerify, SignJWT } from "jose"
import { getMailWrapper, MailGatewaySendError } from "../../../DependencyWrappers/MailWrapper/index.js"
import {
    AuthEmailCode,
    authEmailCodesTable,
    AuthEmailCodePurpose,
} from "../../../Data/Identity/AuthEmailCode.js"
import { AuthIdentity, authIdentitiesTable } from "../../../Data/Identity/AuthIdentity.js"
import {
    AuthMfaFactor,
    authMfaFactorsTable,
    authMfaRecoveryCodesTable,
} from "../../../Data/Identity/AuthMfa.js"
import { authRefreshTokensTable } from "../../../Data/Identity/AuthRefreshToken.js"
import { identityDb } from "../../../Data/IdentityDatabase.js"
import { getRowByIdOrThrow, updateRowReturning } from "../../../Data/Utils/index.js"
import { appDisplayName } from "../../Mail/EmailBrand.js"
import { mailQuotaService } from "../../Mail/MailQuotaService.js"
import { builtinAuthJwtSecret } from "../TokenVerifier.js"
import { isEmulator, isTest } from "../../../Utils/Environment.js"
import { RpcError } from "../../../Utils/RpcError.js"
import {
    defaultAuthEmailTemplates,
    renderAuthEmail,
    resolveAuthEmailTemplate,
    withDefaultText,
    type AuthEmailType,
} from "./AuthEmailTemplates.js"
import { resolveLiveAuthConfig } from "./LiveAuthConfig.js"
import { assertAuthMethodEnabled } from "./AuthMethodPolicy.js"
import { assertNotTestIdentityEmail } from "../TestSession.js"
import { authTokenService } from "./AuthTokenService.js"
import type { OAuthProviderKey, OAuthUserProfile } from "./OAuthProviders.js"
import { hashPassword, isHonouredPasswordHash, sha256Hex, verifyPassword } from "./PasswordHashing.js"
import { buildOtpauthUri, generateTotpSecret, verifyTotpCode } from "./Totp.js"

const CODE_TTL_MS = 10 * 60 * 1000
const CODE_MAX_ATTEMPTS = 5
const CODE_MIN_RESEND_INTERVAL_MS = 60 * 1000
const CODE_MAX_PER_HOUR = 10
const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000
const PASSWORD_MAX_FAILED_ATTEMPTS = 10
const PASSWORD_LOCKOUT_MS = 15 * 60 * 1000
const MIN_PASSWORD_LENGTH = 8
const MFA_CHALLENGE_TTL_SECONDS = 5 * 60
const MFA_MAX_FAILED_ATTEMPTS = 5
const MFA_LOCKOUT_MS = 15 * 60 * 1000
const MFA_RECOVERY_CODE_COUNT = 10

export interface AuthSession {
    accessToken: string
    tokenType: "bearer"
    expiresInSeconds: number
    refreshToken: string
    /** The identity's email; absent for anonymous (guest) sessions. */
    email?: string
}

/**
 * What a primary sign-in flow yields: a session as before, or — when the
 * identity has a confirmed TOTP factor — an MFA challenge the client must
 * answer at /mfa/verify to get the session (see docs/auth.md, "Two-factor
 * authentication").
 */
export type AuthResult =
    { kind: "session"; session: AuthSession } | { kind: "mfaChallenge"; challengeToken: string }

export interface SignUpResult {
    /** True when a confirmation email was sent; the session comes after the link is clicked. */
    requiresConfirmation: boolean
    session?: AuthSession
    /** Set instead of session when the identity already has a confirmed factor. */
    mfaChallengeToken?: string
}

export interface MfaEnrollment {
    /** The base32 TOTP secret, for manual entry. */
    secret: string
    /** What authenticator apps enroll from (QR on web, opened natively on mobile). */
    otpauthUri: string
}

/**
 * The built-in auth service: everything a hosted auth provider used to do for
 * deployed environments, running on the environment's own functions and
 * database. Identities live in auth_identities; sessions are HS256 access
 * tokens (AuthTokenService) plus single-use rotating refresh tokens.
 */
class BuiltinAuthService {
    // ---- Email one-time codes -------------------------------------------

    /**
     * Emails a 6-digit sign-in code (with a magic-link fallback). The
     * identity is created lazily at verification, so mistyped addresses never
     * leave rows behind.
     */
    async sendSignInCode(email: string, siteUrl: string, redirectTo?: string): Promise<void> {
        assertAuthMailSetUp()
        await this.sendCode(normalizeEmail(email), "SIGN_IN", "magicLink", siteUrl, redirectTo)
    }

    /** Emails a password-recovery code. Never discloses whether the email exists. */
    async sendRecoveryCode(email: string, siteUrl: string): Promise<void> {
        // Before the lookup: "not set up" is the same answer for every
        // address, so it never tells whether an account exists.
        assertAuthMailSetUp()
        const identity = await this.getIdentityByEmail(normalizeEmail(email))
        if (identity === undefined) {
            return
        }
        await this.sendCode(normalizeEmail(email), "RECOVERY", "recovery", siteUrl)
    }

    /**
     * Verifies an emailed code. `SIGN_IN`/`SIGN_UP` codes prove the email and
     * sign the user in (creating the identity on first contact); `RECOVERY`
     * codes also sign in, so the client can set a new password with the
     * session (mirrors the previous verify-recovery-then-update flow).
     */
    async verifyEmailCode(request: {
        email: string
        code: string
        purposes: AuthEmailCodePurpose[]
    }): Promise<AuthResult> {
        const email = normalizeEmail(request.email)
        const now = new Date()

        // Dev bypass: on dev postures with AUTH_DEV_CODE opted in, the fixed
        // code signs in any address without a delivered email — deployed
        // dev environments have no test inbox. devSignInCode() is undefined
        // when the variable is unset (the default) and on production posture,
        // where boot additionally refuses the variable (Utils/Env.ts).
        const devCode = devSignInCode()
        if (
            devCode !== undefined &&
            request.purposes.includes("SIGN_IN") &&
            timingSafeEqualHex(sha256Hex(request.code), sha256Hex(devCode))
        ) {
            const identity = await this.findOrCreateIdentityByEmail(email)
            const verified = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
                emailVerifiedAt: identity.emailVerifiedAt ?? now,
                lastSignInAt: now,
                failedPasswordAttempts: 0,
                lockedOutUntil: null,
                ...firstProofReset(identity, "SIGN_IN"),
            })
            await this.endSessionsBeforeFirstProof(identity)
            return await this.completeAuth(verified)
        }

        // Every attempt first spends one unit of budget on EVERY live code
        // for the address, in one conditional statement, and is compared
        // only against the rows that still had budget. Racing guesses
        // therefore cannot all read the same stale count.
        const budgeted = await identityDb
            .update(authEmailCodesTable)
            .set({ attemptCount: sql`${authEmailCodesTable.attemptCount} + 1` })
            .where(
                and(
                    eq(authEmailCodesTable.email, email),
                    isNull(authEmailCodesTable.consumedAt),
                    gt(authEmailCodesTable.expiresAt, now),
                    inArray(authEmailCodesTable.purpose, request.purposes),
                    lt(authEmailCodesTable.attemptCount, CODE_MAX_ATTEMPTS),
                ),
            )
            .returning()
        const codeHash = sha256Hex(request.code)
        const candidate = budgeted.find((row) => timingSafeEqualHex(row.codeHash, codeHash))
        if (candidate === undefined) {
            throw new RpcError("UNAUTHENTICATED", "Invalid or expired code.")
        }
        const match = await this.spendEmailCodeOrThrow(candidate, "Invalid or expired code.")

        const identity = await this.findOrCreateIdentityByEmail(email)
        const verified = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            emailVerifiedAt: identity.emailVerifiedAt ?? now,
            lastSignInAt: now,
            failedPasswordAttempts: 0,
            lockedOutUntil: null,
            ...firstProofReset(identity, match.purpose),
        })
        await this.endSessionsBeforeFirstProof(identity)
        return await this.completeAuth(verified)
    }

    /**
     * Marks a code row consumed in one conditional statement, so two
     * simultaneous requests can never both spend the same row.
     */
    private async spendEmailCodeOrThrow(match: AuthEmailCode, message: string): Promise<AuthEmailCode> {
        const [spent] = await identityDb
            .update(authEmailCodesTable)
            .set({ consumedAt: new Date() })
            .where(and(eq(authEmailCodesTable.id, match.id), isNull(authEmailCodesTable.consumedAt)))
            .returning()
        if (spent === undefined) {
            throw new RpcError("UNAUTHENTICATED", message)
        }
        return spent
    }

    /**
     * Sessions issued to an identity before its mailbox was ever proven
     * belong to whoever attached them, not to the owner now proving it.
     */
    private async endSessionsBeforeFirstProof(identity: AuthIdentity): Promise<void> {
        if (identity.emailVerifiedAt === null && !identity.isAnonymous) {
            await this.revokeAllSessions(identity.id)
        }
    }

    /**
     * Consumes the long token carried by an emailed URL (GET /confirm): the
     * primary path for sign-up confirmation (the email's verify button) and
     * the magic-link fallback for code emails.
     */
    async consumeLinkToken(linkToken: string): Promise<AuthResult> {
        const now = new Date()
        const [match] = await identityDb
            .select()
            .from(authEmailCodesTable)
            .where(
                and(
                    eq(authEmailCodesTable.linkTokenHash, sha256Hex(linkToken)),
                    isNull(authEmailCodesTable.consumedAt),
                    gt(authEmailCodesTable.expiresAt, now),
                ),
            )
        if (match === undefined) {
            throw new RpcError("UNAUTHENTICATED", "Invalid or expired sign-in link.")
        }
        await this.spendEmailCodeOrThrow(match, "Invalid or expired sign-in link.")

        const identity = await this.findOrCreateIdentityByEmail(match.email)
        const verified = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            emailVerifiedAt: identity.emailVerifiedAt ?? now,
            lastSignInAt: now,
            ...firstProofReset(identity, match.purpose),
        })
        await this.endSessionsBeforeFirstProof(identity)
        return await this.completeAuth(verified)
    }

    // ---- Password -------------------------------------------------------

    /**
     * Creates an email+password identity. With mail configured, a
     * confirmation email is sent (a verify-email button/link; see
     * AuthEmailTemplates.ts) and the session comes after the user clicks it;
     * in degraded mode (no SMTP) the account auto-confirms.
     */
    async signUpWithPassword(request: {
        email: string
        password: string
        siteUrl: string
        /** Where the emailed confirmation link returns to; already validated. */
        redirectTo?: string
    }): Promise<SignUpResult> {
        await assertAuthMethodEnabled("password")
        const email = normalizeEmail(request.email)
        assertPasswordStrength(request.password)
        // No way to send the confirmation: the same answer for every
        // address, before anything about the address is looked at.
        // Auto-confirming would mark an address verified on the caller's
        // word alone; only the emulator and tests degrade (below).
        if (getMailWrapper().isConfigured() || (!isEmulator() && !isTest())) {
            assertAuthMailSetUp()
        }

        // Sign-up never touches an identity that already exists, whatever
        // created it (email code, OAuth, an earlier sign-up): writing the
        // caller's password onto it handed the account to anyone who knew
        // the address. Its owner signs in the way they already do, and adds
        // or changes a password from inside their own session.
        const existing = await this.getIdentityByEmail(email)
        if (existing !== undefined) {
            throw new RpcError(
                "ALREADY_EXISTS",
                "An account with this email already exists. Sign in instead.",
            )
        }
        // The password sits on a NEW, unverified identity and cannot sign
        // anyone in until this sign-up's own confirmation is consumed; if the
        // mailbox is first proven any other way it is dropped
        // (unconfirmedPasswordReset).
        const passwordHash = await hashPassword(request.password)
        const identity = await this.insertIdentity({ email, passwordHash })

        if (getMailWrapper().isConfigured()) {
            try {
                await this.sendCode(email, "SIGN_UP", "confirmation", request.siteUrl, request.redirectTo)
            } catch (error) {
                // A confirmation that never went out must not leave the address
                // stuck behind "already exists" with no way to confirm it. Only
                // this attempt's write is undone: the salted hash is unique to
                // it, so a concurrent sign-up that replaced it keeps its own.
                const ownWrite = and(
                    eq(authIdentitiesTable.id, identity.id),
                    eq(authIdentitiesTable.passwordHash, passwordHash),
                )
                await identityDb
                    .delete(authIdentitiesTable)
                    .where(and(ownWrite, isNull(authIdentitiesTable.emailVerifiedAt)))
                throw error
            }
            return { requiresConfirmation: true }
        }
        // Degraded mode (emulator and tests only, and only ever a brand-new
        // address): no way to deliver the confirmation email, so auto-confirm.
        const confirmed = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            emailVerifiedAt: new Date(),
            lastSignInAt: new Date(),
        })
        const result = await this.completeAuth(confirmed)
        return result.kind === "session"
            ? { requiresConfirmation: false, session: result.session }
            : { requiresConfirmation: false, mfaChallengeToken: result.challengeToken }
    }

    async signInWithPassword(request: { email: string; password: string }): Promise<AuthResult> {
        await assertAuthMethodEnabled("password")
        const email = normalizeEmail(request.email)
        const identity = await this.getIdentityByEmail(email)
        // A hash written before the fix is treated as absent: see
        // isHonouredPasswordHash.
        if (identity === undefined || !isHonouredPasswordHash(identity.passwordHash)) {
            if (
                identity !== undefined &&
                identity.passwordHash !== null &&
                (await verifyPassword(request.password, identity.passwordHash))
            ) {
                // A password from before the fix, typed correctly: it still
                // signs nobody in, but its owner is told the way forward
                // (recovery proves the mailbox, then sets a new password).
                throw new RpcError(
                    "FAILED_PRECONDITION",
                    "This password needs to be reset before it can be used. Choose 'Forgot password' to set a new one.",
                )
            }
            // Burn comparable time so missing accounts aren't distinguishable.
            await hashPassword(request.password)
            throw new RpcError("UNAUTHENTICATED", "Invalid email or password.")
        }
        const now = new Date()
        if (identity.lockedOutUntil !== null && identity.lockedOutUntil > now) {
            throw new RpcError(
                "RESOURCE_EXHAUSTED",
                "Too many failed sign-in attempts. Try again in a few minutes.",
            )
        }
        if (!(await verifyPassword(request.password, identity.passwordHash))) {
            const failedAttempts = identity.failedPasswordAttempts + 1
            await identityDb
                .update(authIdentitiesTable)
                .set({
                    failedPasswordAttempts: failedAttempts,
                    lockedOutUntil:
                        failedAttempts >= PASSWORD_MAX_FAILED_ATTEMPTS
                            ? new Date(now.getTime() + PASSWORD_LOCKOUT_MS)
                            : null,
                })
                .where(eq(authIdentitiesTable.id, identity.id))
            throw new RpcError("UNAUTHENTICATED", "Invalid email or password.")
        }
        if (identity.emailVerifiedAt === null) {
            throw new RpcError(
                "FAILED_PRECONDITION",
                "Email not confirmed. Click the verification button in your sign-up email first.",
            )
        }
        const signedIn = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            failedPasswordAttempts: 0,
            lockedOutUntil: null,
            lastSignInAt: now,
        })
        return await this.completeAuth(signedIn)
    }

    /** Sets a new password for a signed-in identity (the recovery flow's last step). */
    async updatePassword(authSubject: string, newPassword: string): Promise<void> {
        await assertAuthMethodEnabled("password")
        assertPasswordStrength(newPassword)
        const identity = await getRowByIdOrThrow(identityDb, authIdentitiesTable, authSubject)
        if (identity.isAnonymous) {
            throw new RpcError("FAILED_PRECONDITION", "Guest sessions cannot set a password.")
        }
        // Setting a password proves nothing about the mailbox: it never
        // stamps the email verified, and an unverified identity verifies
        // first (code sign-in or recovery).
        if (identity.emailVerifiedAt === null) {
            throw new RpcError("FAILED_PRECONDITION", "Confirm your email address before setting a password.")
        }
        await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            passwordHash: await hashPassword(newPassword),
            failedPasswordAttempts: 0,
            lockedOutUntil: null,
        })
    }

    // ---- Anonymous ------------------------------------------------------

    /**
     * Issues a guest session, only where the deploy offers guest sign-in
     * (AuthMethodPolicy.ts). Without the check anyone could mint a signed-in
     * principal, with a user and an account, on a deploy that shows no guest
     * option at all.
     */
    async signInAnonymously(): Promise<AuthSession> {
        await assertAuthMethodEnabled("anonymous")
        const identity = await this.insertIdentity({ isAnonymous: true, lastSignInAt: new Date() })
        return await this.issueSession(identity)
    }

    // ---- OAuth providers (Google, Apple) ---------------------------------

    /**
     * Signs an OAuth profile in (see OAuthProviders.ts for how a provider's
     * flow resolves to one), linking by the provider's subject first, then
     * by (verified) email, then creating a fresh identity. Provider-generic:
     * each provider only needs its subject column on auth_identities.
     */
    async signInWithOAuthProfile(profile: OAuthUserProfile): Promise<AuthResult> {
        // An address the provider does not vouch for is the caller's claim,
        // and sessions bind to users by email: refuse it rather than create
        // or sign in an identity on that claim.
        if (!profile.emailVerified) {
            throw new RpcError(
                "FAILED_PRECONDITION",
                "This provider could not verify your email address. Use the email code option instead.",
            )
        }
        const subjectField = oauthSubjectFields[profile.provider]
        const email = normalizeEmail(profile.email)
        const now = new Date()
        const [bySubject] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable[subjectField], profile.subject))
        let identity: AuthIdentity
        if (bySubject !== undefined) {
            identity = bySubject
            if (bySubject.emailVerifiedAt === null && bySubject.email !== email) {
                // Bound while unverified, and the provider now vouches for a
                // different address than the row carries: not this row's proof.
                throw new RpcError(
                    "FAILED_PRECONDITION",
                    "This provider could not verify your email address. Use the email code option instead.",
                )
            }
            if (bySubject.emailVerifiedAt === null) {
                await this.revokeAllSessions(bySubject.id)
                identity = await updateRowReturning(identityDb, authIdentitiesTable, bySubject.id, {
                    ...firstProofReset(bySubject, "SIGN_IN"),
                    [subjectField]: profile.subject,
                })
            }
        } else {
            const byEmail = await this.getIdentityByEmail(email)
            if (byEmail !== undefined) {
                if (byEmail.emailVerifiedAt === null) {
                    await this.revokeAllSessions(byEmail.id)
                }
                identity = await updateRowReturning(identityDb, authIdentitiesTable, byEmail.id, {
                    // When the provider is the first to prove this mailbox,
                    // nothing attached before (a password, other providers,
                    // sessions) rides along.
                    ...firstProofReset(byEmail, "SIGN_IN"),
                    [subjectField]: profile.subject,
                    displayName: byEmail.displayName ?? profile.displayName,
                })
            } else {
                identity = await this.insertIdentity({
                    email,
                    [subjectField]: profile.subject,
                    displayName: profile.displayName,
                    emailVerifiedAt: profile.emailVerified ? now : null,
                })
            }
        }
        const signedIn = await updateRowReturning(identityDb, authIdentitiesTable, identity.id, {
            emailVerifiedAt: identity.emailVerifiedAt ?? (profile.emailVerified ? now : null),
            lastSignInAt: now,
        })
        return await this.completeAuth(signedIn)
    }

    // ---- Two-factor authentication (TOTP) --------------------------------

    /**
     * Starts (or restarts) TOTP enrollment for a signed-in identity: stores
     * an unconfirmed factor and returns the secret. Unconfirmed factors never
     * gate sign-in, so an abandoned enrollment is harmless and re-enrolling
     * simply rotates the pending secret.
     */
    async enrollMfa(authSubject: string): Promise<MfaEnrollment> {
        const identity = await getRowByIdOrThrow(identityDb, authIdentitiesTable, authSubject)
        if (identity.isAnonymous) {
            throw new RpcError("FAILED_PRECONDITION", "Guest sessions cannot enroll a second factor.")
        }
        const existing = await this.getMfaFactor(authSubject)
        if (existing?.confirmedAt != null) {
            throw new RpcError(
                "ALREADY_EXISTS",
                "Two-factor authentication is already enabled. Disable it before re-enrolling.",
            )
        }
        const secret = generateTotpSecret()
        const secretEncrypted = encryptMfaSecret(secret)
        if (existing !== undefined) {
            await updateRowReturning(identityDb, authMfaFactorsTable, existing.id, { secretEncrypted })
        } else {
            await identityDb.insert(authMfaFactorsTable).values({ authSubject, secretEncrypted })
        }
        return {
            secret,
            otpauthUri: buildOtpauthUri({
                secretBase32: secret,
                accountName: identity.email ?? authSubject,
                issuer: mfaIssuer(),
            }),
        }
    }

    /**
     * Confirms enrollment with the first valid code and returns the recovery
     * codes — plaintext exactly once; only their hashes are stored.
     */
    async confirmMfa(authSubject: string, code: string): Promise<string[]> {
        const factor = await this.getMfaFactor(authSubject)
        if (factor === undefined) {
            throw new RpcError("FAILED_PRECONDITION", "No enrollment in progress. Enroll first.")
        }
        if (factor.confirmedAt !== null) {
            throw new RpcError("ALREADY_EXISTS", "Two-factor authentication is already enabled.")
        }
        if (!verifyTotpCode(decryptMfaSecret(factor.secretEncrypted), code)) {
            throw new RpcError("UNAUTHENTICATED", "Invalid code. Check your authenticator app.")
        }
        await updateRowReturning(identityDb, authMfaFactorsTable, factor.id, {
            confirmedAt: new Date(),
            failedAttempts: 0,
            lockedUntil: null,
        })
        const recoveryCodes = Array.from({ length: MFA_RECOVERY_CODE_COUNT }, generateRecoveryCode)
        await identityDb
            .delete(authMfaRecoveryCodesTable)
            .where(eq(authMfaRecoveryCodesTable.authSubject, authSubject))
        await identityDb.insert(authMfaRecoveryCodesTable).values(
            recoveryCodes.map((recoveryCode) => ({
                authSubject,
                codeHash: sha256Hex(normalizeRecoveryCode(recoveryCode)),
            })),
        )
        return recoveryCodes
    }

    /**
     * Answers an MFA challenge: a valid TOTP code or an unused recovery code
     * mints the full session. Five failures lock the factor for 15 minutes.
     */
    async verifyMfaChallenge(challengeToken: string, code: string): Promise<AuthSession> {
        const authSubject = await this.verifyChallengeToken(challengeToken)
        const factor = await this.getMfaFactor(authSubject)
        if (factor === undefined || factor.confirmedAt === null) {
            // The factor was disabled between challenge and answer; make the
            // client restart sign-in rather than minting from a stale token.
            throw new RpcError("FAILED_PRECONDITION", "Two-factor authentication is not enabled.")
        }
        const now = new Date()
        if (factor.lockedUntil !== null && factor.lockedUntil > now) {
            throw new RpcError("RESOURCE_EXHAUSTED", "Too many failed codes. Try again in a few minutes.")
        }
        const totpValid = verifyTotpCode(decryptMfaSecret(factor.secretEncrypted), code)
        const recoveryValid = !totpValid && (await this.consumeRecoveryCode(authSubject, code))
        if (!totpValid && !recoveryValid) {
            const failedAttempts = factor.failedAttempts + 1
            await updateRowReturning(identityDb, authMfaFactorsTable, factor.id, {
                failedAttempts,
                lockedUntil:
                    failedAttempts >= MFA_MAX_FAILED_ATTEMPTS
                        ? new Date(now.getTime() + MFA_LOCKOUT_MS)
                        : null,
            })
            throw new RpcError("UNAUTHENTICATED", "Invalid code.")
        }
        await updateRowReturning(identityDb, authMfaFactorsTable, factor.id, {
            failedAttempts: 0,
            lockedUntil: null,
        })
        const identity = await updateRowReturning(identityDb, authIdentitiesTable, authSubject, {
            lastSignInAt: now,
        })
        return await this.issueSession(identity)
    }

    /** Disables MFA. Requires a current TOTP or recovery code, not just a session. */
    async disableMfa(authSubject: string, code: string): Promise<void> {
        const factor = await this.getMfaFactor(authSubject)
        if (factor === undefined) {
            throw new RpcError("FAILED_PRECONDITION", "Two-factor authentication is not enabled.")
        }
        if (factor.confirmedAt !== null) {
            const totpValid = verifyTotpCode(decryptMfaSecret(factor.secretEncrypted), code)
            const recoveryValid = !totpValid && (await this.consumeRecoveryCode(authSubject, code))
            if (!totpValid && !recoveryValid) {
                throw new RpcError("UNAUTHENTICATED", "Invalid code.")
            }
        }
        await identityDb.delete(authMfaFactorsTable).where(eq(authMfaFactorsTable.id, factor.id))
        await identityDb
            .delete(authMfaRecoveryCodesTable)
            .where(eq(authMfaRecoveryCodesTable.authSubject, authSubject))
    }

    /** Whether the identity has a confirmed factor (the Settings surface reads this). */
    async isMfaEnabled(authSubject: string): Promise<boolean> {
        const factor = await this.getMfaFactor(authSubject)
        return factor?.confirmedAt != null
    }

    /**
     * The session-elevation seam every primary flow funnels through: a
     * confirmed factor turns the would-be session into a short-lived
     * challenge token whose only power is /mfa/verify (the token verifier
     * rejects purpose-scoped tokens as access tokens).
     */
    private async completeAuth(identity: AuthIdentity): Promise<AuthResult> {
        const factor = await this.getMfaFactor(identity.id)
        if (factor?.confirmedAt == null) {
            return { kind: "session", session: await this.issueSession(identity) }
        }
        const challengeToken = await new SignJWT({ purpose: "mfa_challenge" })
            .setProtectedHeader({ alg: "HS256" })
            .setSubject(identity.id)
            .setIssuer("builtin-auth")
            .setIssuedAt()
            .setExpirationTime(`${MFA_CHALLENGE_TTL_SECONDS}s`)
            .sign(builtinAuthJwtSecret())
        return { kind: "mfaChallenge", challengeToken }
    }

    private async verifyChallengeToken(challengeToken: string): Promise<string> {
        try {
            const { payload } = await jwtVerify(challengeToken, builtinAuthJwtSecret(), {
                algorithms: ["HS256"],
            })
            if (payload.purpose !== "mfa_challenge" || typeof payload.sub !== "string") {
                throw new RpcError("UNAUTHENTICATED", "Not an MFA challenge token.")
            }
            return payload.sub
        } catch (error) {
            if (error instanceof RpcError) throw error
            throw new RpcError("UNAUTHENTICATED", "Invalid or expired challenge. Sign in again.", {
                cause: error,
            })
        }
    }

    private async getMfaFactor(authSubject: string): Promise<AuthMfaFactor | undefined> {
        const [factor] = await identityDb
            .select()
            .from(authMfaFactorsTable)
            .where(eq(authMfaFactorsTable.authSubject, authSubject))
        return factor
    }

    private async consumeRecoveryCode(authSubject: string, code: string): Promise<boolean> {
        const codeHash = sha256Hex(normalizeRecoveryCode(code))
        const rows = await identityDb
            .select()
            .from(authMfaRecoveryCodesTable)
            .where(
                and(
                    eq(authMfaRecoveryCodesTable.authSubject, authSubject),
                    isNull(authMfaRecoveryCodesTable.usedAt),
                ),
            )
        const match = rows.find((row) => timingSafeEqualHex(row.codeHash, codeHash))
        if (match === undefined) {
            return false
        }
        await identityDb
            .update(authMfaRecoveryCodesTable)
            .set({ usedAt: new Date() })
            .where(eq(authMfaRecoveryCodesTable.id, match.id))
        return true
    }

    // ---- Sessions -------------------------------------------------------

    /** Rotates a refresh token; reuse of a consumed token revokes the identity's sessions. */
    async refreshSession(refreshToken: string): Promise<AuthSession> {
        const [row] = await identityDb
            .select()
            .from(authRefreshTokensTable)
            .where(eq(authRefreshTokensTable.tokenHash, sha256Hex(refreshToken)))
        const now = new Date()
        if (row === undefined || row.revokedAt !== null || row.expiresAt <= now) {
            throw new RpcError("UNAUTHENTICATED", "Invalid or expired refresh token.")
        }
        if (row.consumedAt !== null) {
            // Single-use token replayed: treat as theft, kill every session.
            await this.revokeAllSessions(row.authSubject)
            throw new RpcError("UNAUTHENTICATED", "Refresh token was already used.")
        }
        await identityDb
            .update(authRefreshTokensTable)
            .set({ consumedAt: now })
            .where(eq(authRefreshTokensTable.id, row.id))
        const identity = await getRowByIdOrThrow(identityDb, authIdentitiesTable, row.authSubject)
        return await this.issueSession(identity)
    }

    async signOut(refreshToken: string): Promise<void> {
        await this.signOutByTokenHash(sha256Hex(refreshToken))
    }

    /**
     * Revokes by the token's SHA-256 (what the table stores). Clients retry a
     * sign-out with the hash so they never keep the refresh token itself
     * after signing out; the hash can revoke but cannot be refreshed.
     */
    async signOutByTokenHash(tokenHash: string): Promise<void> {
        await identityDb
            .update(authRefreshTokensTable)
            .set({ revokedAt: new Date() })
            .where(eq(authRefreshTokensTable.tokenHash, tokenHash.toLowerCase()))
    }

    async revokeAllSessions(authSubject: string): Promise<void> {
        await identityDb
            .update(authRefreshTokensTable)
            .set({ revokedAt: new Date() })
            .where(
                and(
                    eq(authRefreshTokensTable.authSubject, authSubject),
                    isNull(authRefreshTokensTable.revokedAt),
                ),
            )
    }

    private async issueSession(identity: AuthIdentity): Promise<AuthSession> {
        // Sessions bind to application users by email, so only a proven
        // mailbox (or a guest, who has none) gets one.
        if (!identity.isAnonymous && identity.emailVerifiedAt === null) {
            throw new RpcError("UNAUTHENTICATED", "Confirm your email address to sign in.")
        }
        if (identity.email !== null && identity.email !== undefined) {
            assertNotTestIdentityEmail(identity.email)
        }
        const minted = await authTokenService.mintAccessToken(identity)
        const refreshToken = crypto.randomBytes(48).toString("base64url")
        await identityDb.insert(authRefreshTokensTable).values({
            authSubject: identity.id,
            tokenHash: sha256Hex(refreshToken),
            expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        })
        return {
            accessToken: minted.accessToken,
            tokenType: "bearer",
            expiresInSeconds: minted.expiresInSeconds,
            refreshToken,
            email: identity.email ?? undefined,
        }
    }

    // ---- Internals ------------------------------------------------------

    private async sendCode(
        email: string,
        purpose: AuthEmailCodePurpose,
        emailType: AuthEmailType,
        siteUrl: string,
        redirectTo?: string,
    ): Promise<void> {
        const mailWrapper = getMailWrapper()
        assertAuthMailSetUp()
        await this.assertSendAllowed(email)

        // The environment-wide daily quota (docs/mail.md). Auth mail shares
        // the counter with template mail but is allowed up to twice the
        // quota, so a template flood can't lock users out of sign-in. Unlike
        // the mail kernel's silent degrade, auth surfaces the refusal:
        // claiming a code was sent when it wasn't would strand the user.
        // The gateway transport skips it: the platform counts and caps
        // sign-in mail itself.
        if (mailWrapper.sendAuthCode === undefined && !(await mailQuotaService.tryReserveSend("auth"))) {
            throw new RpcError(
                "RESOURCE_EXHAUSTED",
                "This environment's daily email quota is exhausted. Try again later.",
            )
        }

        const code = generateSixDigitCode()
        const linkToken = crypto.randomBytes(32).toString("base64url")
        // Every outcome an anonymous caller can observe about THIS address
        // (sent, or refused for the address) is answered no sooner than the
        // response floor, so timing does not tell them apart.
        const sendStartedAt = Date.now()
        const [codeRow] = await identityDb
            .insert(authEmailCodesTable)
            .values({
                email,
                purpose,
                codeHash: sha256Hex(code),
                linkTokenHash: sha256Hex(linkToken),
                expiresAt: new Date(Date.now() + CODE_TTL_MS),
            })
            .returning({ id: authEmailCodesTable.id })

        if (mailWrapper.sendAuthCode !== undefined) {
            // Gateway transport (MAIL_TRANSPORT=gateway): structured input
            // only. The platform renders the project's stored template,
            // builds the confirmation link on this environment's auth
            // function and picks the sign-in sender.
            try {
                await mailWrapper.sendAuthCode({
                    toEmail: email,
                    template: emailType,
                    code,
                    linkToken,
                    redirectTo,
                })
            } catch (error) {
                await identityDb.delete(authEmailCodesTable).where(eq(authEmailCodesTable.id, codeRow.id))
                const failure = gatewayAuthMailFailure(error)
                if (failure.message === RECIPIENT_REFUSED_MESSAGE) {
                    await waitForResponseFloor(sendStartedAt)
                }
                throw failure
            }
            await waitForResponseFloor(sendStartedAt)
            return
        }

        const authPublicUrl = (process.env.AUTH_PUBLIC_URL ?? "").replace(/\/$/, "")
        const confirmationUrl =
            `${authPublicUrl}/confirm?token=${linkToken}` +
            (redirectTo !== undefined ? `&redirect_to=${encodeURIComponent(redirectTo)}` : "")
        // The live config (platform-maintained secret, ~60s cache) wins so
        // dashboard template saves and sender-domain changes apply without a
        // redeploy. When present it is authoritative — a type it omits means
        // the kernel default, not the deploy-time env override, so removing
        // an override applies immediately too. Env config is the fallback
        // when there is no live secret (sandbox, fetch failure).
        const live = await resolveLiveAuthConfig()
        const template = live
            ? withDefaultText(emailType, live.templates[emailType] ?? defaultAuthEmailTemplates[emailType])
            : resolveAuthEmailTemplate(emailType)
        const rendered = renderAuthEmail(template, {
            token: code,
            confirmationUrl,
            siteUrl,
            appName: appDisplayName(process.env, siteUrl),
        })
        try {
            await getMailWrapper().sendMail({ toEmail: email, sender: live?.sender, ...rendered })
        } catch (error) {
            // An email that never went out doesn't count against the resend throttle.
            await identityDb.delete(authEmailCodesTable).where(eq(authEmailCodesTable.id, codeRow.id))
            const failure = authMailFailure(error)
            if (failure.message === RECIPIENT_REFUSED_MESSAGE) {
                await waitForResponseFloor(sendStartedAt)
            }
            throw failure
        }
        await waitForResponseFloor(sendStartedAt)
    }

    /**
     * Deletes email-code rows whose expiry is at least `olderThanMs` in the
     * past (consumed or not — verification only ever reads live rows, and
     * the resend throttle only looks one hour back, so long-expired rows
     * are pure dead weight). The jobs registry runs this hourly
     * (src/Jobs/JobsRegistry.ts); the generous cutoff keeps the throttle
     * window and any in-flight verification untouched. Idempotent —
     * deleting nothing is success — as every job handler must be.
     */
    async purgeExpiredEmailCodes(olderThanMs = 24 * 60 * 60 * 1000): Promise<number> {
        const cutoff = new Date(Date.now() - olderThanMs)
        const deleted = await identityDb
            .delete(authEmailCodesTable)
            .where(lt(authEmailCodesTable.expiresAt, cutoff))
            .returning({ id: authEmailCodesTable.id })
        return deleted.length
    }

    /** Per-address send throttle: one email per minute, ten per hour. */
    private async assertSendAllowed(email: string): Promise<void> {
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)
        const recent = await identityDb
            .select({ createdAt: authEmailCodesTable.rowCreatedAt })
            .from(authEmailCodesTable)
            .where(
                and(eq(authEmailCodesTable.email, email), gt(authEmailCodesTable.rowCreatedAt, oneHourAgo)),
            )
        if (recent.length >= CODE_MAX_PER_HOUR) {
            throw new RpcError("RESOURCE_EXHAUSTED", "Too many codes requested. Try again later.")
        }
        const newestMs = Math.max(...recent.map((row) => row.createdAt.getTime()), 0)
        if (Date.now() - newestMs < CODE_MIN_RESEND_INTERVAL_MS) {
            throw new RpcError(
                "RESOURCE_EXHAUSTED",
                "A code was just sent. Wait a minute before requesting another.",
            )
        }
    }

    private async getIdentityByEmail(email: string): Promise<AuthIdentity | undefined> {
        const [identity] = await identityDb
            .select()
            .from(authIdentitiesTable)
            .where(eq(authIdentitiesTable.email, email))
        return identity
    }

    private async findOrCreateIdentityByEmail(email: string): Promise<AuthIdentity> {
        const existing = await this.getIdentityByEmail(email)
        if (existing !== undefined) {
            return existing
        }
        try {
            return await this.insertIdentity({ email })
        } catch (error) {
            // Lost a concurrent-create race; the unique(email) row now exists.
            const raced = await this.getIdentityByEmail(email)
            if (raced !== undefined) {
                return raced
            }
            throw error
        }
    }

    private async insertIdentity(
        values: Partial<typeof authIdentitiesTable.$inferInsert>,
    ): Promise<AuthIdentity> {
        if (typeof values.email === "string") {
            assertNotTestIdentityEmail(values.email)
        }
        const [identity] = await identityDb
            .insert(authIdentitiesTable)
            .values(values as typeof authIdentitiesTable.$inferInsert)
            .returning()
        return identity
    }
}

/** Which auth_identities column carries each provider's stable subject. */
const oauthSubjectFields = {
    google: "googleSubject",
    apple: "appleSubject",
    github: "githubSubject",
    facebook: "facebookSubject",
    discord: "discordSubject",
    x: "xSubject",
    linkedin: "linkedinSubject",
} as const satisfies Record<OAuthProviderKey, keyof AuthIdentity>

/**
 * A failed auth email as a person-readable error. A permanent SMTP refusal
 * (5xx: the provider rejected the recipient) means the address is the
 * problem; anything else is a delivery outage worth retrying.
 */
function authMailFailure(error: unknown): RpcError {
    const responseCode = (error as { responseCode?: unknown } | null)?.responseCode
    if (typeof responseCode === "number" && responseCode >= 500 && responseCode < 600) {
        // The detail (which may say why the relay refused the address)
        // stays in the server log only.
        console.error(`Auth email refused for the recipient by the relay: smtp=${responseCode}`)
        return recipientRefused()
    }
    console.error("Auth email delivery failed.", error)
    return new RpcError("UNAVAILABLE", "We couldn't send the email just now. Try again in a minute.")
}

/**
 * The one answer for every "cannot send to this address" case, in both
 * transports, caps included. Never more specific: see
 * gatewayAuthMailFailure.
 */
export const RECIPIENT_REFUSED_MESSAGE =
    "We couldn't send a sign-in email to that address. Check it, or try again later."

/**
 * The answer when this app cannot send sign-in mail at all (a setup fact,
 * the same for every address and every retry), as distinct from a
 * transient failure ("try again in a minute"). The reason is logged only.
 */
export const AUTH_MAIL_NOT_SET_UP_MESSAGE = "Sign-in email is not set up for this app yet."

/**
 * Throws AUTH_MAIL_NOT_SET_UP_MESSAGE when the staged transport cannot send
 * at all (MailWrapper.setupProblem): no SMTP host, an SMTP account the
 * platform gave no password (a new environment on a kernel without the
 * mail gateway), or the gateway asked for without its token. Called before
 * anything about the address is read, so it reveals nothing about it.
 */
function assertAuthMailSetUp(): void {
    const wrapper = getMailWrapper()
    const problem = wrapper.isConfigured()
        ? (wrapper.setupProblem?.() ?? null)
        : (wrapper.setupProblem?.() ?? "no mail transport is configured")
    if (problem !== null) {
        console.error(`[Auth] Sign-in email is not set up: ${problem}`)
        throw new RpcError("FAILED_PRECONDITION", AUTH_MAIL_NOT_SET_UP_MESSAGE)
    }
}

/** Gateway refusal reasons that are about the recipient address. */
const RECIPIENT_REFUSAL_REASONS = new Set([
    "recipient_suppressed",
    "invalid_auth_mail",
    "auth_recipient_not_member",
    "recipient_not_allowed",
    // Caps: per address, and per environment (free plan or held). A
    // distinct, faster answer would tell an anonymous caller that this
    // address was asked for recently, or that the app is near its limit.
    "auth_recipient_rate_limited",
    "auth_hourly_cap_reached",
    "auth_daily_cap_reached",
])

function recipientRefused(): RpcError {
    return new RpcError("INVALID_ARGUMENT", RECIPIENT_REFUSED_MESSAGE)
}

/**
 * Sign-in mail answers (sent, or refused for the address) take at least
 * this long, so a refusal (decided before any provider call) is not
 * faster than a real send (caps included). Outages answer at once.
 */
let responseFloorMs = process.env.NODE_ENV === "test" ? 0 : 1_500
let floorSleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForResponseFloor(startedAt: number): Promise<void> {
    const remaining = responseFloorMs - (Date.now() - startedAt)
    if (remaining > 0) {
        await floorSleep(remaining)
    }
}

/** Test-only: sets the response floor and its sleep (undefined restores the defaults). */
export function setAuthMailResponseFloorForTests(
    ms: number | undefined,
    sleep?: (ms: number) => Promise<void>,
): void {
    responseFloorMs = ms ?? (process.env.NODE_ENV === "test" ? 0 : 1_500)
    floorSleep = sleep ?? ((wait) => new Promise((resolve) => setTimeout(resolve, wait)))
}

/**
 * A sign-in email the platform mail gateway did not send, as a
 * person-readable error. Fails closed: the code row is already gone and
 * nothing is confirmed. Every refusal about the address, caps and rate
 * limits included, gets the one generic answer (RECIPIENT_REFUSED_MESSAGE)
 * with the same status and the same response floor, so an anonymous
 * caller cannot tell a capped address from a suppressed one or a
 * non-member; everything else is "we could not send your code, try
 * again". The log line names the reason (the owner also sees it in the
 * platform's mail log), never the code.
 */
function gatewayAuthMailFailure(error: unknown): RpcError {
    if (error instanceof MailGatewaySendError) {
        console.error(
            `Auth email not sent by the mail gateway: reason=${error.reason} http=${error.httpStatus}`,
        )
        if (RECIPIENT_REFUSAL_REASONS.has(error.reason)) {
            // One answer for every "cannot send to this address" case:
            // suppressed, not a member of the organisation (free plan),
            // invalid. Distinct answers would let anyone probe who is a
            // member or who bounced. The reason stays in the log line above.
            return recipientRefused()
        }
        return new RpcError("UNAVAILABLE", "We could not send your code. Try again in a minute.")
    }
    if (error instanceof RpcError) {
        console.error(`Auth email not sent by the mail gateway: ${error.status} ${error.message}`)
        return new RpcError("UNAVAILABLE", "We could not send your code. Try again in a minute.")
    }
    console.error("Auth email delivery through the mail gateway failed.", error)
    return new RpcError("UNAVAILABLE", "We could not send your code. Try again in a minute.")
}

/**
 * Every real sign-in path normalizes its address here, so this is also where
 * reserved test-identity addresses (TestSession.ts) are refused: nobody can
 * request a code for, sign up with, recover, or link an OAuth profile to one,
 * whatever sign-in methods or AUTH_DEV_CODE the app has on.
 */
function normalizeEmail(email: string): string {
    const normalized = email.trim().toLowerCase()
    assertNotTestIdentityEmail(normalized)
    return normalized
}

function assertPasswordStrength(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) {
        throw new RpcError("INVALID_ARGUMENT", `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`)
    }
}

function generateSixDigitCode(): string {
    return String(crypto.randomInt(0, 1000000)).padStart(6, "0")
}

/** What authenticator apps display next to the account. */
function mfaIssuer(): string {
    const appName = process.env.APP_NAME
    if (appName !== undefined && appName !== "") {
        return appName
    }
    const appBaseUrl = process.env.APP_BASE_URL
    if (appBaseUrl !== undefined && appBaseUrl !== "") {
        try {
            return new URL(appBaseUrl).hostname
        } catch {
            // Fall through to the generic issuer.
        }
    }
    return "App"
}

/** "xxxx-xxxx-xxxx" from an unambiguous lowercase alphabet. */
function generateRecoveryCode(): string {
    const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
    const group = (): string =>
        Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("")
    return `${group()}-${group()}-${group()}`
}

function normalizeRecoveryCode(code: string): string {
    return code
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
}

// The TOTP secret is encrypted at rest with a key derived from the
// per-environment AUTH_JWT_SECRET, so a database dump alone cannot mint
// codes. Format: base64url(iv).base64url(tag).base64url(ciphertext).
function mfaSecretCipherKey(): Buffer {
    return crypto
        .createHash("sha256")
        .update("builtin-auth-mfa-secret:")
        .update(Buffer.from(builtinAuthJwtSecret()))
        .digest()
}

function encryptMfaSecret(secretBase32: string): string {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm", mfaSecretCipherKey(), iv)
    const ciphertext = Buffer.concat([cipher.update(secretBase32, "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return [iv, tag, ciphertext].map((part) => part.toString("base64url")).join(".")
}

function decryptMfaSecret(payload: string): string {
    const [iv, tag, ciphertext] = payload.split(".").map((part) => Buffer.from(part, "base64url"))
    const decipher = crypto.createDecipheriv("aes-256-gcm", mfaSecretCipherKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

/**
 * The fixed dev sign-in code, or undefined whenever the bypass must be off:
 * AUTH_DEV_CODE unset or empty (the default — the bypass path is then
 * unreachable), or a posture that never allows it (deployed production,
 * where the boot guard in Utils/Env.ts also refuses to start).
 */
function devSignInCode(): string | undefined {
    const code = process.env.AUTH_DEV_CODE
    if (code === undefined || code === "") {
        return undefined
    }
    if (!isEmulator() && !isTest() && process.env.DEPLOY_POSTURE !== "dev") {
        return undefined
    }
    return code
}

/**
 * What the first proof of a mailbox removes from an identity whose email was
 * never verified: everything attached before it. A password there was chosen
 * by whoever typed the address at sign-up (only that sign-up's own
 * confirmation, a SIGN_UP code or link, keeps it), and provider links were
 * bound without the owner. A verified identity is left untouched.
 */
function firstProofReset(
    identity: AuthIdentity,
    provenBy: AuthEmailCodePurpose,
): Partial<Pick<AuthIdentity, "passwordHash" | (typeof oauthSubjectFields)[OAuthProviderKey]>> {
    if (identity.emailVerifiedAt !== null) {
        return {}
    }
    const reset: Partial<Record<keyof AuthIdentity, null>> = {}
    if (identity.passwordHash !== null && provenBy !== "SIGN_UP") {
        reset.passwordHash = null
    }
    for (const subjectField of Object.values(oauthSubjectFields)) {
        if (identity[subjectField] !== null) {
            reset[subjectField] = null
        }
    }
    return reset
}

function timingSafeEqualHex(a: string, b: string): boolean {
    const bufferA = Buffer.from(a, "hex")
    const bufferB = Buffer.from(b, "hex")
    return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB)
}

export const builtinAuthService = new BuiltinAuthService()
