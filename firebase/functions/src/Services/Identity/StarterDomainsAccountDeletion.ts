import { and, asc, eq, inArray, ne, or } from "drizzle-orm"
import { cfoInvitesTable } from "../../Data/Cfo/CfoInvite.js"
import { cfoMembershipsTable } from "../../Data/Cfo/CfoMembership.js"
import { cfoDb } from "../../Data/CfoDatabase.js"
import { creditDocumentsTable } from "../../Data/Credit/CreditDocument.js"
import { creditLcsTable } from "../../Data/Credit/CreditLc.js"
import { creditDb } from "../../Data/CreditDatabase.js"
import { driveAlbumEntriesTable, driveAlbumsTable } from "../../Data/Drive/DriveAlbum.js"
import { driveEntriesTable } from "../../Data/Drive/DriveEntry.js"
import { driveDb } from "../../Data/DriveDatabase.js"
import { flowLinesTable } from "../../Data/Flow/FlowLine.js"
import { flowTemplatesTable } from "../../Data/Flow/FlowTemplate.js"
import { flowDb } from "../../Data/FlowDatabase.js"
import { checkoutSessionsTable } from "../../Data/Payments/CheckoutSession.js"
import { paymentsDb } from "../../Data/PaymentsDatabase.js"
import { pitchDecksTable } from "../../Data/Pitch/PitchDeck.js"
import { pitchSlidesTable } from "../../Data/Pitch/PitchSlide.js"
import { pitchDb } from "../../Data/PitchDatabase.js"
import { projectsTable } from "../../Data/Project/Project.js"
import { projectMembershipsTable } from "../../Data/Project/ProjectMembership.js"
import { projectDb } from "../../Data/ProjectDatabase.js"
import { usersTable } from "../../Data/Identity/User.js"
import { identityDb } from "../../Data/IdentityDatabase.js"
import { quickBooksService } from "../QuickBooks/QuickBooksService.js"

/**
 * Account deletion for the starter's own example domains (AGENTS.md: Cfo,
 * Credit, Drive, Flow, Pitch, Project, QuickBooks, and checkout sessions).
 * They ship with every project, so the kernel handles them here, before the
 * app's own part (AccountDeletionSeed.ts) and before the user row goes.
 *
 * The rule (one domain model: a row belongs to whoever its key names):
 *
 * - Strictly per-user rows are the person's: deleted, children first.
 *   Drive entries and albums, Credit LCs and documents, Pitch decks and
 *   slides, Flow templates and lines, their CFO membership.
 * - Shared rows stay with the people still using them. A project other
 *   members are in loses only this person's membership. When that leaves
 *   it without an OWNER, its longest-standing EDITOR becomes one,
 *   preferring an editor in the person's own account over an outside
 *   collaborator; a VIEWER is never promoted. With only viewers left the
 *   project stays, ownerless (still readable; an operator can make someone
 *   its owner). createdBy moves to an owner or editor; with neither left it
 *   keeps naming the deleted person (it grants nothing, and the API shows
 *   a "Deleted user" there). A project nobody else is in is deleted.
 * - Accounting connections (QuickBooks, Xero) are the person's own grant at
 *   the provider: deleted, and a live Intuit grant revoked at Intuit first
 *   (QuickBooksService.deleteConnectionsForAccountDeletion). Never handed
 *   to anyone else.
 * - Payment records are kept for accounting: checkout sessions lose the
 *   user id (as an anonymous checkout).
 * - CFO invitations they sent, or that were addressed to them, are revoked;
 *   memberships they invited no longer name them.
 *
 * Uploads these rows referenced are the person's own and are deleted with
 * their uploads afterwards. Safe to run twice.
 */
export async function deleteStarterDomainDataForUser(deletion: {
    userId: string
    email: string
    accountDeleted: boolean
    successorUserId: string | null
}): Promise<void> {
    const { userId } = deletion

    // Drive: album memberships of their entries or albums, then both.
    const entryIds = (
        await driveDb
            .select({ id: driveEntriesTable.id })
            .from(driveEntriesTable)
            .where(eq(driveEntriesTable.userId, userId))
    ).map((row) => row.id)
    const albumIds = (
        await driveDb
            .select({ id: driveAlbumsTable.id })
            .from(driveAlbumsTable)
            .where(eq(driveAlbumsTable.userId, userId))
    ).map((row) => row.id)
    if (entryIds.length > 0 || albumIds.length > 0) {
        await driveDb
            .delete(driveAlbumEntriesTable)
            .where(
                or(
                    entryIds.length > 0 ? inArray(driveAlbumEntriesTable.entryId, entryIds) : undefined,
                    albumIds.length > 0 ? inArray(driveAlbumEntriesTable.albumId, albumIds) : undefined,
                ),
            )
    }
    await driveDb.delete(driveEntriesTable).where(eq(driveEntriesTable.userId, userId))
    await driveDb.delete(driveAlbumsTable).where(eq(driveAlbumsTable.userId, userId))

    // Pitch: slides of their decks, then the decks.
    const deckIds = (
        await pitchDb
            .select({ id: pitchDecksTable.id })
            .from(pitchDecksTable)
            .where(eq(pitchDecksTable.userId, userId))
    ).map((row) => row.id)
    if (deckIds.length > 0) {
        await pitchDb.delete(pitchSlidesTable).where(inArray(pitchSlidesTable.deckId, deckIds))
    }
    await pitchDb.delete(pitchDecksTable).where(eq(pitchDecksTable.userId, userId))

    // Flow: lines of their templates, then the templates.
    const templateIds = (
        await flowDb
            .select({ id: flowTemplatesTable.id })
            .from(flowTemplatesTable)
            .where(eq(flowTemplatesTable.userId, userId))
    ).map((row) => row.id)
    if (templateIds.length > 0) {
        await flowDb.delete(flowLinesTable).where(inArray(flowLinesTable.templateId, templateIds))
    }
    await flowDb.delete(flowTemplatesTable).where(eq(flowTemplatesTable.userId, userId))

    // Credit: documents (also any filed against their LCs), then the LCs.
    const lcIds = (
        await creditDb
            .select({ id: creditLcsTable.id })
            .from(creditLcsTable)
            .where(eq(creditLcsTable.userId, userId))
    ).map((row) => row.id)
    await creditDb
        .delete(creditDocumentsTable)
        .where(
            or(
                eq(creditDocumentsTable.userId, userId),
                lcIds.length > 0 ? inArray(creditDocumentsTable.lcId, lcIds) : undefined,
            ),
        )
    await creditDb.delete(creditLcsTable).where(eq(creditLcsTable.userId, userId))

    // CFO: their membership; invitations from or to them; others' memberships
    // stop naming them as the inviter.
    await cfoDb.delete(cfoMembershipsTable).where(eq(cfoMembershipsTable.userId, userId))
    await cfoDb
        .update(cfoMembershipsTable)
        .set({ invitedByUserId: null, rowUpdatedAt: new Date() })
        .where(eq(cfoMembershipsTable.invitedByUserId, userId))
    await cfoDb
        .update(cfoInvitesTable)
        .set({ status: "REVOKED", rowUpdatedAt: new Date() })
        .where(
            and(
                eq(cfoInvitesTable.status, "PENDING"),
                or(
                    eq(cfoInvitesTable.invitedByUserId, userId),
                    eq(cfoInvitesTable.email, deletion.email.toLowerCase()),
                ),
            ),
        )

    const [me] = await identityDb
        .select({ accountId: usersTable.accountId })
        .from(usersTable)
        .where(eq(usersTable.id, userId))
    await leaveProjects(userId, me?.accountId)

    // QuickBooks / Xero connections they made: their own grant at the
    // provider, so deleted (revoked there first), never handed to anyone.
    await quickBooksService.deleteConnectionsForAccountDeletion(userId)

    // Payment records stay (accounting); they no longer name the person.
    await paymentsDb
        .update(checkoutSessionsTable)
        .set({ userId: null, rowUpdatedAt: new Date() })
        .where(eq(checkoutSessionsTable.userId, userId))
}

/** Removes the person from every project; see the rule above. */
async function leaveProjects(userId: string, accountId: string | undefined): Promise<void> {
    const projectIds = [
        ...new Set([
            ...(
                await projectDb
                    .select({ projectId: projectMembershipsTable.projectId })
                    .from(projectMembershipsTable)
                    .where(eq(projectMembershipsTable.userId, userId))
            ).map((row) => row.projectId),
            ...(
                await projectDb
                    .select({ id: projectsTable.id })
                    .from(projectsTable)
                    .where(eq(projectsTable.createdByUserId, userId))
            ).map((row) => row.id),
        ]),
    ]
    // Which editors are in the person's own account, read before the
    // per-project transactions (identity is another database).
    const teammates = await teammateEditors(projectIds, accountId)
    for (const projectId of projectIds) {
        await projectDb.transaction(async (tx) => {
            await tx
                .delete(projectMembershipsTable)
                .where(
                    and(
                        eq(projectMembershipsTable.projectId, projectId),
                        eq(projectMembershipsTable.userId, userId),
                    ),
                )
            const remaining = await tx
                .select()
                .from(projectMembershipsTable)
                .where(
                    and(
                        eq(projectMembershipsTable.projectId, projectId),
                        ne(projectMembershipsTable.userId, userId),
                    ),
                )
                .orderBy(asc(projectMembershipsTable.rowCreatedAt), asc(projectMembershipsTable.id))
            if (remaining.length === 0) {
                await tx.delete(projectsTable).where(eq(projectsTable.id, projectId))
                return
            }
            let owner = remaining.find((membership) => membership.role === "OWNER")
            if (owner === undefined) {
                // The longest-standing editor in their own account, else
                // the longest-standing editor; never a viewer.
                const editors = remaining.filter((membership) => membership.role === "EDITOR")
                owner = editors.find((editor) => teammates.has(editor.userId)) ?? editors[0]
                if (owner !== undefined) {
                    await tx
                        .update(projectMembershipsTable)
                        .set({ role: "OWNER", rowUpdatedAt: new Date() })
                        .where(eq(projectMembershipsTable.id, owner.id))
                }
            }
            // Only viewers left: no owner, and createdBy stays (never a viewer).
            if (owner === undefined) {
                return
            }
            await tx
                .update(projectsTable)
                .set({ createdByUserId: owner.userId, rowUpdatedAt: new Date() })
                .where(and(eq(projectsTable.id, projectId), eq(projectsTable.createdByUserId, userId)))
        })
    }
}

/** The users editing any of these projects who are in the given account. */
async function teammateEditors(projectIds: string[], accountId: string | undefined): Promise<Set<string>> {
    if (projectIds.length === 0 || accountId === undefined) {
        return new Set()
    }
    const editorIds = [
        ...new Set(
            (
                await projectDb
                    .select({ userId: projectMembershipsTable.userId })
                    .from(projectMembershipsTable)
                    .where(
                        and(
                            inArray(projectMembershipsTable.projectId, projectIds),
                            eq(projectMembershipsTable.role, "EDITOR"),
                        ),
                    )
            ).map((row) => row.userId),
        ),
    ]
    if (editorIds.length === 0) {
        return new Set()
    }
    return new Set(
        (
            await identityDb
                .select({ id: usersTable.id })
                .from(usersTable)
                .where(and(eq(usersTable.accountId, accountId), inArray(usersTable.id, editorIds)))
        ).map((row) => row.id),
    )
}
