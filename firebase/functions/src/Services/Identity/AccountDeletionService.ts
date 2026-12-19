import { and, eq, inArray, sql } from "drizzle-orm"
import { purchasesTable } from "../../Data/Payments/Purchase.js"
import { subscriptionsTable } from "../../Data/Payments/Subscription.js"
import { paymentsDb } from "../../Data/PaymentsDatabase.js"
import { pushDevicesTable } from "../../Data/Push/PushDevice.js"
import { pushDb } from "../../Data/PushDatabase.js"
import { identityDb } from "../../Data/IdentityDatabase.js"
import { Principal } from "../../Utils/Principal.js"
import { RpcError } from "../../Utils/RpcError.js"
import { appDisplayName } from "../Mail/EmailBrand.js"
import { mailService } from "../Mail/MailService.js"
import { storageService } from "../Storage/StorageService.js"
import { accessTokenEventsTable, accessTokensTable } from "./AccessTokenTable.js"
import { deleteAppDataForUser } from "./AccountDeletionSeed.js"
import type { AppleRevokeOutcome } from "./BuiltinAuth/AppleTokens.js"
import { isRecentSignInSession } from "./AuthSessionTable.js"
import { builtinAuthService } from "./BuiltinAuth/BuiltinAuthService.js"
import { deleteStarterDomainDataForUser } from "./StarterDomainsAccountDeletion.js"
import { teamService } from "./TeamService.js"
import { userService } from "./UserService.js"

/** What the client shows when the session is too old to delete the account. */
export const ACCOUNT_DELETION_SIGN_IN_AGAIN_MESSAGE =
    "For your security, sign in again, then delete your account within 10 minutes."

/**
 * In-app account deletion (App Store guideline 5.1.1(v); docs/auth.md,
 * "Deleting an account"). One call, `deleteMyAccount`, from the person's own
 * signed-in session:
 *
 * 1. Checks: a session (never a personal access token), signed in within
 *    the last 10 minutes on this very session (auth_sessions, as for access
 *    tokens) unless it is a guest (who cannot sign in again) or a
 *    development test persona; no live subscription (cancel it first, so
 *    nobody is billed for a deleted account); and not the last owner of an
 *    account other people are in (make someone else an owner first).
 * 2. The plan, under the account lock (TeamService.planAccountDeletion):
 *    whether the account goes with them, who takes over the team's records
 *    when it does not, and every pending invitation they sent or were sent
 *    revoked, so nobody joins or leaves through one while this runs.
 * 3. Signed out everywhere (every session ended) before anything is deleted.
 * 4. The starter's example domains (StarterDomainsAccountDeletion.ts), then
 *    the app's own rows (AccountDeletionSeed.ts, app code).
 * 5. Their uploads (objects too), except those the team's records still
 *    reference (the seed's keepUploadIds), which move to the successor;
 *    their access tokens and push devices. Before the app's part and the
 *    upload hand-over, the successor is re-checked under the account lock
 *    (TeamService.assertPlannedSuccessor): no longer an owner, and the
 *    deletion stops (ABORTED) before anything is handed to them.
 * 6. The user, the invitations they sent, and the account when nobody else
 *    is in it (TeamService, under the account lock).
 * 7. Their sign-in: the Sign in with Apple token revoked at Apple, the
 *    identity and everything built-in auth keeps for it deleted
 *    (BuiltinAuthService.deleteIdentity); then a re-check deletes any user
 *    a sign-in on another device got for the identity meanwhile.
 * 8. Payment records are kept for accounting but no longer name them
 *    (purchases.buyer_email cleared; checkout sessions lose the user id).
 *    The Stripe customer record is not deleted (docs/auth.md).
 * 9. A confirmation email to the address the account had.
 *
 * Every step is safe to run again. A deletion that fails before step 7
 * leaves the identity, so the person signs in again and asks again; a
 * failure in step 7 or later leaves nothing they could sign in to.
 */
class AccountDeletionService {
    async deleteMyAccount(principal: Principal | undefined): Promise<void> {
        const userId = principal?.userId
        if (principal === undefined || userId === undefined) {
            throw new RpcError("UNAUTHENTICATED", "Sign in to delete your account.")
        }
        if (principal.accessToken !== undefined) {
            throw new RpcError(
                "PERMISSION_DENIED",
                "An access token cannot delete an account. Sign in to the app and delete it in Settings.",
            )
        }
        await assertRecentSignIn(principal)
        const user = await userService.getUserByIdOrThrow(userId)
        await assertNoLiveSubscription(userId)
        const plan = await teamService.planAccountDeletion(userId)
        const hasBuiltinIdentity =
            principal.testSession === undefined && (process.env.AUTH_MODE ?? "builtin") === "builtin"

        // Signed out everywhere first: from here on no other device's session
        // can act, or bring a user back for this identity (PrincipalService).
        if (hasBuiltinIdentity) {
            await builtinAuthService.revokeAllSessions(principal.authSubject)
        }

        await deleteStarterDomainDataForUser({
            userId,
            email: user.email,
            accountDeleted: plan.accountDeleted,
            successorUserId: plan.successorUserId,
        })
        const handsOver = !plan.accountDeleted && plan.successorUserId !== null
        // The app's part may hand records to the successor: re-check first
        // that they are still an owner (ABORTED otherwise; try again).
        if (handsOver) {
            await teamService.assertPlannedSuccessor(userId, plan)
        }
        const appResult = await deleteAppDataForUser({
            user,
            accountDeleted: plan.accountDeleted,
            successorUserId: plan.successorUserId,
        })

        const keepUploadIds = plan.accountDeleted ? [] : (appResult?.keepUploadIds ?? [])
        if (handsOver && keepUploadIds.length > 0) {
            // Re-checked immediately before the hand-over.
            const toUserId = await teamService.assertPlannedSuccessor(userId, plan)
            await storageService.deleteUploadsForAccountDeletion(userId, {
                uploadIds: keepUploadIds,
                toUserId,
            })
        } else {
            await storageService.deleteUploadsForAccountDeletion(userId)
        }
        const tokenIds = (
            await identityDb
                .select({ id: accessTokensTable.id })
                .from(accessTokensTable)
                .where(eq(accessTokensTable.userId, userId))
        ).map((row) => row.id)
        if (tokenIds.length > 0) {
            await identityDb
                .delete(accessTokenEventsTable)
                .where(inArray(accessTokenEventsTable.tokenId, tokenIds))
        }
        await identityDb.delete(accessTokenEventsTable).where(eq(accessTokenEventsTable.userId, userId))
        await identityDb.delete(accessTokensTable).where(eq(accessTokensTable.userId, userId))
        await pushDb.delete(pushDevicesTable).where(eq(pushDevicesTable.userId, userId))

        await teamService.deleteMemberForAccountDeletion(userId, plan)

        // Test personas have no built-in identity: their subject is the
        // platform's, and a fresh sign-in makes the persona a new user.
        let appleRevoke: AppleRevokeOutcome = "NO_TOKEN"
        let strayUserDeleted = false
        if (hasBuiltinIdentity) {
            appleRevoke = (await builtinAuthService.deleteIdentity(principal.authSubject)).appleRevoke
            // A sign-in on another device between the user's deletion and the
            // identity's could have got a new user for it: delete that too,
            // and whatever session it still has.
            strayUserDeleted = await teamService.deleteUserProvisionedDuringDeletion(principal.authSubject)
            if (strayUserDeleted) {
                await builtinAuthService.deleteIdentity(principal.authSubject)
            }
        }

        await paymentsDb
            .update(purchasesTable)
            .set({ buyerEmail: null })
            .where(sql`lower(${purchasesTable.buyerEmail}) = ${user.email.toLowerCase()}`)

        console.info(
            JSON.stringify({
                event: "auth.account_deleted",
                accountDeleted: plan.accountDeleted,
                appleRevoke,
                strayUserDeleted,
                testSession: principal.testSession !== undefined,
            }),
        )
        // A guest's address is a placeholder, not a mailbox.
        if (principal.isGuest !== true) {
            await notifyAccountDeleted(user.email)
        }
    }
}

/**
 * The same step-up as access tokens and password changes: the caller's own
 * session (its `sid`) completed a sign-in within RECENT_SIGN_IN_MS. Local
 * mode (emulator and tests) has no identities; a test persona's session is
 * itself minted moments before use; a guest has no way to sign in again.
 */
async function assertRecentSignIn(principal: Principal): Promise<void> {
    if (
        (process.env.AUTH_MODE ?? "builtin") !== "builtin" ||
        principal.testSession !== undefined ||
        principal.isGuest === true
    ) {
        return
    }
    if (!(await isRecentSignInSession(principal.authSubject, principal.sessionId))) {
        throw new RpcError("FAILED_PRECONDITION", ACCOUNT_DELETION_SIGN_IN_AGAIN_MESSAGE)
    }
}

async function assertNoLiveSubscription(userId: string): Promise<void> {
    const [live] = await paymentsDb
        .select({ id: subscriptionsTable.id })
        .from(subscriptionsTable)
        .where(
            and(
                eq(subscriptionsTable.userId, userId),
                inArray(subscriptionsTable.status, ["ACTIVE", "PAST_DUE"]),
            ),
        )
        .limit(1)
    if (live !== undefined) {
        throw new RpcError(
            "FAILED_PRECONDITION",
            "Cancel your subscription first (Settings, Manage billing), then delete your account. Nothing was deleted.",
        )
    }
}

/** Best effort: the account is gone either way, and a failure is logged without the address. */
async function notifyAccountDeleted(email: string): Promise<void> {
    try {
        await mailService.sendTemplatedMail({
            toEmail: email,
            templateKey: "accountDeleted",
            variables: { siteName: appDisplayName() },
        })
    } catch (error) {
        console.error(JSON.stringify({ event: "auth.account_deleted.notify_failed", error: String(error) }))
    }
}

export const accountDeletionService = new AccountDeletionService()
