import type { User } from "../../Data/Identity/User.js"

/**
 * YOUR APP'S part of account deletion (Settings > Delete account, the
 * `deleteMyAccount` mutation; App Store guideline 5.1.1(v)). This file is
 * app code; edit it.
 *
 * The kernel has already signed the person out everywhere and handled the
 * starter's example domains (StarterDomainsAccountDeletion.ts). It calls
 * this next, then deletes what it owns: their uploads, the user, their
 * sign-in identity, access tokens, push devices, the team invitations they
 * sent, the Sign in with Apple token (revoked at Apple), and the account
 * itself when nobody else is in it. It anonymises payment records (they are
 * kept for accounting) and emails a confirmation.
 *
 * Delete (or anonymise, where the law makes you keep a record) every row
 * your own domains keep about this person, keyed the way your tables key
 * them:
 *
 * - Rows keyed by `user.id` that are theirs alone (their notes, their
 *   memberships): always delete.
 * - Rows the team shares (keyed by `user.accountId`): when `accountDeleted`
 *   is true, delete them. Otherwise other people still use the account and
 *   its data stays theirs: keep the rows, and where a row names this person
 *   (createdByUserId and the like) and must name a living user, move it to
 *   `successorUserId`, the owner who takes over.
 * - Uploads: the kernel deletes every upload of theirs after this returns,
 *   except the ids you return in `keepUploadIds`. Return the uploads that
 *   records the team keeps still reference; they move to `successorUserId`.
 *   Ignored when the account is deleted.
 *
 *     await notesDb.delete(notesTable).where(eq(notesTable.userId, deletion.user.id))
 *     if (deletion.accountDeleted) {
 *         await notesDb.delete(notesTable).where(eq(notesTable.accountId, deletion.user.accountId))
 *         return {}
 *     }
 *     const kept = await reportsDb
 *         .update(reportsTable)
 *         .set({ authorUserId: deletion.successorUserId! })
 *         .where(eq(reportsTable.authorUserId, deletion.user.id))
 *         .returning({ uploadId: reportsTable.attachmentUploadId })
 *     return { keepUploadIds: kept.map((row) => row.uploadId) }
 *
 * Make it safe to run twice. Throwing stops the deletion before the kernel
 * deletes anything of its own (the starter's example domains are already
 * handled); the person is signed out by then, signs in again and retries.
 */
export async function deleteAppDataForUser(_deletion: {
    user: User
    /** True when this person is alone in their account, which is deleted with them. */
    accountDeleted: boolean
    /** When the team continues: the owner who takes over the team's records this person made. */
    successorUserId: string | null
}): Promise<{ keepUploadIds?: string[] }> {
    // TODO(your app): delete this person's rows in your own domains (above).
    // The starter's example domains are handled by the kernel.
    return {}
}
