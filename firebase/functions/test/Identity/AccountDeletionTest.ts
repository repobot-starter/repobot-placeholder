import crypto from "node:crypto"
import { expect } from "chai"
import * as sinon from "sinon"
import { eq, sql } from "drizzle-orm"
import { decodeJwt, SignJWT } from "jose"
import { cfoInvitesTable } from "../../src/Data/Cfo/CfoInvite.js"
import { cfoMembershipsTable } from "../../src/Data/Cfo/CfoMembership.js"
import { cfoDb } from "../../src/Data/CfoDatabase.js"
import { creditDocumentsTable } from "../../src/Data/Credit/CreditDocument.js"
import { creditLcsTable } from "../../src/Data/Credit/CreditLc.js"
import { creditDb } from "../../src/Data/CreditDatabase.js"
import { driveAlbumEntriesTable, driveAlbumsTable } from "../../src/Data/Drive/DriveAlbum.js"
import { driveEntriesTable } from "../../src/Data/Drive/DriveEntry.js"
import { driveDb } from "../../src/Data/DriveDatabase.js"
import { flowLinesTable } from "../../src/Data/Flow/FlowLine.js"
import { flowTemplatesTable } from "../../src/Data/Flow/FlowTemplate.js"
import { flowDb } from "../../src/Data/FlowDatabase.js"
import { accountInvitationsTable } from "../../src/Data/Identity/AccountInvitation.js"
import { checkoutSessionsTable } from "../../src/Data/Payments/CheckoutSession.js"
import { pitchDecksTable } from "../../src/Data/Pitch/PitchDeck.js"
import { pitchSlidesTable } from "../../src/Data/Pitch/PitchSlide.js"
import { pitchDb } from "../../src/Data/PitchDatabase.js"
import { projectsTable } from "../../src/Data/Project/Project.js"
import { projectMembershipsTable } from "../../src/Data/Project/ProjectMembership.js"
import { projectDb } from "../../src/Data/ProjectDatabase.js"
import { quickBooksConnectionsTable } from "../../src/Data/QuickBooks/QuickBooksConnection.js"
import { quickBooksDb } from "../../src/Data/QuickBooksDatabase.js"
import { accessTokensTable } from "../../src/Data/Identity/AccessToken.js"
import { accountsTable } from "../../src/Data/Identity/Account.js"
import { appleTokensTable } from "../../src/Data/Identity/AppleToken.js"
import { authIdentitiesTable } from "../../src/Data/Identity/AuthIdentity.js"
import { authRefreshTokensTable } from "../../src/Data/Identity/AuthRefreshToken.js"
import { authSessionsTable } from "../../src/Data/Identity/AuthSession.js"
import { usersTable } from "../../src/Data/Identity/User.js"
import { identityDb } from "../../src/Data/IdentityDatabase.js"
import { purchasesTable } from "../../src/Data/Payments/Purchase.js"
import { subscriptionsTable } from "../../src/Data/Payments/Subscription.js"
import { paymentsDb } from "../../src/Data/PaymentsDatabase.js"
import { pushDevicesTable } from "../../src/Data/Push/PushDevice.js"
import { pushDb } from "../../src/Data/PushDatabase.js"
import { uploadsTable } from "../../src/Data/Storage/Upload.js"
import { storageDb } from "../../src/Data/StorageDatabase.js"
import { FakeIntuitWrapper } from "../../src/DependencyWrappers/IntuitWrapper/FakeIntuitWrapper.js"
import { setIntuitWrapperForTests } from "../../src/DependencyWrappers/IntuitWrapper/index.js"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import { accessTokenService } from "../../src/Services/Identity/AccessTokenService.js"
import {
    decryptAppleToken,
    exchangeAppleAuthorizationCode,
} from "../../src/Services/Identity/BuiltinAuth/AppleTokens.js"
import { builtinAuthService } from "../../src/Services/Identity/BuiltinAuth/BuiltinAuthService.js"
import { principalService } from "../../src/Services/Identity/PrincipalService.js"
import { teamService } from "../../src/Services/Identity/TeamService.js"
import { storageService } from "../../src/Services/Storage/StorageService.js"
import { resetTokenVerifierForTests } from "../../src/Services/Identity/TokenVerifier.js"
import { userService } from "../../src/Services/Identity/UserService.js"
import { Principal } from "../../src/Utils/Principal.js"
import { RpcError } from "../../src/Utils/RpcError.js"
import { randomEmail } from "../Utils/Factories/RandomValues.js"
import { executeGql } from "../Utils/Gql/GqlUtils.js"

const deleteMutation = `mutation($input: DeleteMyAccountInput!) { deleteMyAccount(input: $input) }`

/**
 * In-app account deletion (App Store guideline 5.1.1(v)): `deleteMyAccount`
 * from a recent session deletes the person's data, ends every session,
 * revokes their Sign in with Apple token (Apple's endpoint is stubbed here,
 * never called) and emails a confirmation.
 */
describe("Account deletion", function () {
    let mail: FakeMailWrapper
    let fetchStub: sinon.SinonStub
    /** The `sub` of the id_token the stubbed Apple token endpoint returns. */
    let appleTokenSubject = "apple-subject-1"
    const savedEnv: Record<string, string | undefined> = {}
    const env = {
        AUTH_MODE: "builtin",
        AUTH_JWT_SECRET: "cd".repeat(32),
        APPLE_SIGNIN_SERVICES_ID: "com.example.deletion.web",
        APPLE_SIGNIN_TEAM_ID: "TEAM123456",
        APPLE_SIGNIN_KEY_ID: "KEY1234567",
        APPLE_SIGNIN_PRIVATE_KEY: crypto
            .generateKeyPairSync("ec", { namedCurve: "P-256" })
            .privateKey.export({ format: "pem", type: "pkcs8" })
            .toString(),
    }

    before(function () {
        for (const [key, value] of Object.entries(env)) {
            savedEnv[key] = process.env[key]
            process.env[key] = value
        }
        resetTokenVerifierForTests()
    })
    after(function () {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        resetTokenVerifierForTests()
        setMailWrapperForTests(undefined)
    })
    beforeEach(function () {
        mail = new FakeMailWrapper()
        setMailWrapperForTests(mail)
        // Apple is never reached from a test: every fetch is answered here.
        fetchStub = sinon.stub(globalThis, "fetch").callsFake(async (input: string | URL | Request) => {
            const url = String(input instanceof Request ? input.url : input)
            if (url === "https://appleid.apple.com/auth/revoke") {
                return new Response("", { status: 200 })
            }
            if (url === "https://appleid.apple.com/auth/token") {
                const idToken = await new SignJWT({ sub: appleTokenSubject })
                    .setProtectedHeader({ alg: "HS256" })
                    .sign(new TextEncoder().encode("unused-by-the-check"))
                return Response.json({ id_token: idToken, refresh_token: "apple-refresh-from-code" })
            }
            throw new Error(`unexpected fetch in a test: ${url}`)
        })
    })
    afterEach(function () {
        fetchStub.restore()
    })

    /** Signs in with an emailed code, like the app: a real session with its own `sid`. */
    async function signIn(email: string) {
        await builtinAuthService.sendSignInCode(email, "https://app.example.test")
        const code = mail.lastMessageTo(email)!.html.match(/>(\d{6})</)![1]
        const result = await builtinAuthService.verifyEmailCode({
            email,
            code,
            purposes: ["SIGN_IN", "SIGN_UP"],
        })
        if (result.kind !== "session") throw new Error("expected a session")
        const principal = (await principalService.principalFromAuthorizationHeader(
            `Bearer ${result.session.accessToken}`,
        ))!
        return { session: result.session, principal, user: (await userService.getUserByEmail(email))! }
    }

    async function deleteAccount(
        context: Mocha.Context,
        principal: Principal,
        confirm = true,
    ): Promise<string> {
        const response = await executeGql(
            context.apolloServer,
            deleteMutation,
            { input: { confirm } },
            principal,
        )
        if (response.body.kind !== "single") throw new Error("Unexpected incremental response.")
        const error = response.body.singleResult.errors?.[0]
        return error === undefined ? "OK" : String(error.extensions?.code)
    }

    async function rowsOf(authSubject: string, userId: string) {
        return {
            users: await identityDb.select().from(usersTable).where(eq(usersTable.id, userId)),
            identities: await identityDb
                .select()
                .from(authIdentitiesTable)
                .where(eq(authIdentitiesTable.id, authSubject)),
            refreshTokens: await identityDb
                .select()
                .from(authRefreshTokensTable)
                .where(eq(authRefreshTokensTable.authSubject, authSubject)),
            sessions: await identityDb
                .select()
                .from(authSessionsTable)
                .where(eq(authSessionsTable.authSubject, authSubject)),
            accessTokens: await identityDb
                .select()
                .from(accessTokensTable)
                .where(eq(accessTokensTable.userId, userId)),
            pushDevices: await pushDb
                .select()
                .from(pushDevicesTable)
                .where(eq(pushDevicesTable.userId, userId)),
            uploads: await storageDb.select().from(uploadsTable).where(eq(uploadsTable.userId, userId)),
            appleTokens: await identityDb
                .select()
                .from(appleTokensTable)
                .where(eq(appleTokensTable.authSubject, authSubject)),
        }
    }

    it("deletes the person's data, ends every session, revokes Apple and emails a confirmation", async function () {
        const email = randomEmail()
        const { session, principal, user } = await signIn(email)
        // What they own: an access token, a push device, an upload, an
        // Apple sign-in token, a purchase receipt.
        await accessTokenService.createAccessToken({
            principal,
            name: "script",
            expiresInDays: 30,
            readOnly: true,
        })
        await pushDb.insert(pushDevicesTable).values({
            userId: user.id,
            platform: "IOS",
            endpoint: `token-${crypto.randomUUID()}`,
            subscriptionJson: "{}",
            rotatedAt: new Date(),
        })
        await storageDb.insert(uploadsTable).values({
            userId: user.id,
            storageKey: `uploads/test-${crypto.randomUUID()}`,
            contentType: "image/png",
            sizeBytes: 10,
            visibility: "PRIVATE",
            status: "READY",
        })
        await builtinAuthService.signInWithOAuthProfile({
            provider: "apple",
            subject: `apple-${crypto.randomUUID()}`,
            email,
            emailVerified: true,
            appleRefreshToken: { refreshToken: "apple-refresh-1", clientId: "com.example.deletion.app" },
        })
        const [stored] = await identityDb
            .select()
            .from(appleTokensTable)
            .where(eq(appleTokensTable.authSubject, principal.authSubject))
        expect(stored!.refreshTokenEncrypted).to.not.contain("apple-refresh-1")
        expect(decryptAppleToken(stored!.refreshTokenEncrypted)).to.equal("apple-refresh-1")
        const [purchase] = await paymentsDb
            .insert(purchasesTable)
            .values({
                checkoutSessionId: `cs_${crypto.randomUUID()}`,
                provider: "LOCAL",
                productKey: "book",
                productName: "Book",
                amountTotal: 1200,
                currency: "usd",
                buyerEmail: email.toUpperCase(),
            })
            .returning()

        expect(await deleteAccount(this, principal)).to.equal("OK")

        const rows = await rowsOf(principal.authSubject, user.id)
        for (const [table, found] of Object.entries(rows)) {
            expect(found, table).to.have.length(0)
        }
        expect(
            await identityDb.select().from(accountsTable).where(eq(accountsTable.id, user.accountId)),
        ).to.have.length(0)
        const [anonymised] = await paymentsDb
            .select()
            .from(purchasesTable)
            .where(eq(purchasesTable.id, purchase!.id))
        expect(anonymised!.buyerEmail).to.equal(null)

        // Apple was asked to revoke the stored token, as the client it was issued to.
        const revoke = fetchStub.getCalls().find((call) => String(call.args[0]).endsWith("/auth/revoke"))
        expect(revoke, "Apple revoke call").to.not.equal(undefined)
        const body = new URLSearchParams(String((revoke!.args[1] as RequestInit).body))
        expect(body.get("token")).to.equal("apple-refresh-1")
        expect(body.get("client_id")).to.equal("com.example.deletion.app")
        expect(body.get("token_type_hint")).to.equal("refresh_token")
        expect(decodeJwt(body.get("client_secret")!).sub).to.equal("com.example.deletion.app")

        // Signed out everywhere: the refresh token is dead, and the still
        // unexpired access JWT never brings the user back.
        await expectRefused(builtinAuthService.refreshSession(session.refreshToken), "UNAUTHENTICATED")
        await expectRefused(
            principalService.principalFromAuthorizationHeader(`Bearer ${session.accessToken}`),
            "UNAUTHENTICATED",
        )
        expect(await userService.getUserByEmail(email)).to.equal(undefined)

        const confirmation = mail.lastMessageTo(email)
        expect(confirmation?.subject).to.match(/account was deleted/)
    })

    it("asks for a recent sign-in on this session, and deletes nothing without one", async function () {
        const { principal, user } = await signIn(randomEmail())
        await identityDb
            .update(authSessionsTable)
            .set({ signedInAt: new Date(Date.now() - 11 * 60 * 1000) })
            .where(eq(authSessionsTable.id, principal.sessionId!))
        expect(await deleteAccount(this, principal)).to.equal("FAILED_PRECONDITION")
        expect(await deleteAccount(this, { ...principal, sessionId: undefined })).to.equal(
            "FAILED_PRECONDITION",
        )
        expect((await rowsOf(principal.authSubject, user.id)).users).to.have.length(1)
    })

    it("refuses an access token, an unconfirmed call and a live subscription", async function () {
        const { principal, user } = await signIn(randomEmail())
        const created = await accessTokenService.createAccessToken({
            principal,
            name: "bot",
            expiresInDays: 30,
        })
        const viaToken = await principalService.principalFromAuthorizationHeader(`Bearer ${created.secret}`, {
            readOnlyEnforced: true,
        })
        expect(await deleteAccount(this, viaToken!)).to.equal("PERMISSION_DENIED")
        expect(await deleteAccount(this, principal, false)).to.equal("INVALID_ARGUMENT")

        await paymentsDb.insert(subscriptionsTable).values({
            checkoutSessionId: `cs_${crypto.randomUUID()}`,
            userId: user.id,
            provider: "LOCAL",
            productKey: "studio",
            productName: "Studio",
            amountTotal: 2900,
            currency: "usd",
            recurringInterval: "MONTH",
            status: "ACTIVE",
        })
        expect(await deleteAccount(this, principal)).to.equal("FAILED_PRECONDITION")
        expect((await rowsOf(principal.authSubject, user.id)).users).to.have.length(1)
    })

    it("keeps a team's account for the people still in it, and refuses its last owner", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        // The member joins the owner's account.
        await identityDb.execute(
            sql`update users set account_id = ${owner.user.accountId}, account_role = 'MEMBER' where id = ${member.user.id}`,
        )
        const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }

        // The only owner of an account other people are in must hand it over first.
        expect(await deleteAccount(this, owner.principal)).to.equal("FAILED_PRECONDITION")

        expect(await deleteAccount(this, memberPrincipal)).to.equal("OK")
        expect(
            await identityDb.select().from(accountsTable).where(eq(accountsTable.id, owner.user.accountId)),
        ).to.have.length(1)
        expect(await userService.getUserByEmail(owner.user.email)).to.not.equal(undefined)
        expect(await userService.getUserByEmail(member.user.email)).to.equal(undefined)

        // Alone again: the owner may now delete, account and all.
        expect(await deleteAccount(this, owner.principal)).to.equal("OK")
        expect(
            await identityDb.select().from(accountsTable).where(eq(accountsTable.id, owner.user.accountId)),
        ).to.have.length(0)
    })

    it("deletes without an Apple token to revoke, and never calls Apple then", async function () {
        const { principal } = await signIn(randomEmail())
        expect(await deleteAccount(this, principal)).to.equal("OK")
        expect(fetchStub.called).to.equal(false)
    })

    it("exchanges a native authorization code as the app's client id", async function () {
        appleTokenSubject = "apple-subject-1"
        const token = await exchangeAppleAuthorizationCode({
            code: "one-time-code",
            clientId: "com.example.deletion.app",
            expectedSubject: "apple-subject-1",
        })
        expect(token).to.deep.equal({
            refreshToken: "apple-refresh-from-code",
            clientId: "com.example.deletion.app",
        })
        const body = new URLSearchParams(String((fetchStub.firstCall.args[1] as RequestInit).body))
        expect(body.get("client_id")).to.equal("com.example.deletion.app")
        expect(body.get("grant_type")).to.equal("authorization_code")
        expect(decodeJwt(body.get("client_secret")!).sub).to.equal("com.example.deletion.app")

        // Apple refusing is not a failed sign-in: no token, nothing thrown.
        fetchStub.callsFake(async () => new Response("{}", { status: 400 }))
        expect(
            await exchangeAppleAuthorizationCode({
                code: "used",
                clientId: "com.example.deletion.app",
                expectedSubject: "apple-subject-1",
            }),
        ).to.equal(undefined)
    })

    it("keeps no Apple token from a code whose id_token names someone else", async function () {
        // A code from another person's sign-in, sent alongside this person's
        // identity token: Apple's id_token for it names the other person.
        appleTokenSubject = "someone-else"
        expect(
            await exchangeAppleAuthorizationCode({
                code: "other-persons-code",
                clientId: "com.example.deletion.app",
                expectedSubject: "apple-subject-1",
            }),
        ).to.equal(undefined)
        fetchStub.callsFake(async () => Response.json({ refresh_token: "no-id-token" }))
        expect(
            await exchangeAppleAuthorizationCode({
                code: "code",
                clientId: "com.example.deletion.app",
                expectedSubject: "apple-subject-1",
            }),
        ).to.equal(undefined)
    })

    /** Puts `member` into `owner`'s account as a MEMBER (their own empty account stays behind). */
    async function joinTeam(owner: { user: { accountId: string } }, member: { user: { id: string } }) {
        await identityDb.execute(
            sql`update users set account_id = ${owner.user.accountId}, account_role = 'MEMBER' where id = ${member.user.id}`,
        )
    }

    async function upload(userId: string): Promise<string> {
        const [row] = await storageDb
            .insert(uploadsTable)
            .values({
                userId,
                storageKey: `uploads/test-${crypto.randomUUID()}`,
                contentType: "image/png",
                sizeBytes: 10,
                visibility: "PRIVATE",
                status: "READY",
            })
            .returning()
        return row!.id
    }

    it("deletes the person's rows in the starter's example domains and hands shared ones over", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        await joinTeam(owner, member)
        const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }
        const userId = member.user.id

        // Theirs alone.
        const [entry] = await driveDb
            .insert(driveEntriesTable)
            .values({ userId, uploadId: await upload(userId), name: "a.png", kind: "FILE" })
            .returning()
        const [album] = await driveDb.insert(driveAlbumsTable).values({ userId, name: "Trip" }).returning()
        await driveDb.insert(driveAlbumEntriesTable).values({ albumId: album!.id, entryId: entry!.id })
        const [deck] = await pitchDb
            .insert(pitchDecksTable)
            .values({ userId, name: "Seed", companyName: "Acme" })
            .returning()
        await pitchDb
            .insert(pitchSlidesTable)
            .values({ deckId: deck!.id, position: 0, kind: "COVER", title: "Acme", body: "" })
        const [template] = await flowDb
            .insert(flowTemplatesTable)
            .values({ userId, name: "2027", startMonth: "2027-01", monthCount: 12 })
            .returning()
        await flowDb.insert(flowLinesTable).values({
            templateId: template!.id,
            position: 0,
            label: "Sales",
            section: "INCOME",
            budgets: "0",
        })
        const [lc] = await creditDb
            .insert(creditLcsTable)
            .values({
                userId,
                uploadId: await upload(userId),
                reference: "LC1",
                currency: "usd",
                amountMinorUnits: 100,
                expiryDate: "2027-01-01",
                goodsDescription: "Logs",
                documentsRequired: "Invoice",
            })
            .returning()
        await creditDb.insert(creditDocumentsTable).values({
            lcId: lc!.id,
            userId,
            uploadId: await upload(userId),
            kind: "COMMERCIAL_INVOICE",
        })
        await cfoDb.insert(cfoMembershipsTable).values({ userId, role: "ADVISOR" })
        const [clientMembership] = await cfoDb
            .insert(cfoMembershipsTable)
            .values({ userId: owner.user.id, role: "CLIENT", invitedByUserId: userId })
            .returning()
        const [cfoInvite] = await cfoDb
            .insert(cfoInvitesTable)
            .values({ email: randomEmail().toLowerCase(), invitedByUserId: userId })
            .returning()
        // A project only they are in, and one shared with the owner (an
        // EDITOR there) where they are its only OWNER.
        const [solo] = await projectDb
            .insert(projectsTable)
            .values({ name: "Solo", status: "ACTIVE", createdByUserId: userId })
            .returning()
        await projectDb.insert(projectMembershipsTable).values({ projectId: solo!.id, userId, role: "OWNER" })
        const [shared] = await projectDb
            .insert(projectsTable)
            .values({ name: "Shared", status: "ACTIVE", createdByUserId: userId })
            .returning()
        await projectDb.insert(projectMembershipsTable).values([
            { projectId: shared!.id, userId, role: "OWNER" },
            { projectId: shared!.id, userId: owner.user.id, role: "EDITOR" },
        ])
        // Their accounting connection (personal: deleted, never handed over).
        const [connection] = await quickBooksDb
            .insert(quickBooksConnectionsTable)
            .values({ realmId: "realm-1", companyName: "Acme", mode: "LOCAL", connectedByUserId: userId })
            .returning()
        const [checkout] = await paymentsDb
            .insert(checkoutSessionsTable)
            .values({
                provider: "LOCAL",
                status: "PAID",
                userId,
                productKey: "book",
                productName: "Book",
                amountTotal: 100,
                currency: "usd",
                checkoutUrl: "https://app.example.test/checkout",
            })
            .returning()

        expect(await deleteAccount(this, memberPrincipal)).to.equal("OK")

        for (const [name, rows] of Object.entries({
            driveEntries: await driveDb
                .select()
                .from(driveEntriesTable)
                .where(eq(driveEntriesTable.userId, userId)),
            driveAlbums: await driveDb
                .select()
                .from(driveAlbumsTable)
                .where(eq(driveAlbumsTable.userId, userId)),
            albumEntries: await driveDb
                .select()
                .from(driveAlbumEntriesTable)
                .where(eq(driveAlbumEntriesTable.albumId, album!.id)),
            pitchDecks: await pitchDb
                .select()
                .from(pitchDecksTable)
                .where(eq(pitchDecksTable.userId, userId)),
            pitchSlides: await pitchDb
                .select()
                .from(pitchSlidesTable)
                .where(eq(pitchSlidesTable.deckId, deck!.id)),
            flowTemplates: await flowDb
                .select()
                .from(flowTemplatesTable)
                .where(eq(flowTemplatesTable.userId, userId)),
            flowLines: await flowDb
                .select()
                .from(flowLinesTable)
                .where(eq(flowLinesTable.templateId, template!.id)),
            creditLcs: await creditDb.select().from(creditLcsTable).where(eq(creditLcsTable.userId, userId)),
            creditDocuments: await creditDb
                .select()
                .from(creditDocumentsTable)
                .where(eq(creditDocumentsTable.lcId, lc!.id)),
            cfoMemberships: await cfoDb
                .select()
                .from(cfoMembershipsTable)
                .where(eq(cfoMembershipsTable.userId, userId)),
            soloProject: await projectDb.select().from(projectsTable).where(eq(projectsTable.id, solo!.id)),
            memberships: await projectDb
                .select()
                .from(projectMembershipsTable)
                .where(eq(projectMembershipsTable.userId, userId)),
            uploads: await storageDb.select().from(uploadsTable).where(eq(uploadsTable.userId, userId)),
        })) {
            expect(rows, name).to.have.length(0)
        }
        // Shared rows stay with the team and no longer name them.
        const [sharedAfter] = await projectDb
            .select()
            .from(projectsTable)
            .where(eq(projectsTable.id, shared!.id))
        expect(sharedAfter!.createdByUserId).to.equal(owner.user.id)
        const [ownerMembership] = await projectDb
            .select()
            .from(projectMembershipsTable)
            .where(eq(projectMembershipsTable.projectId, shared!.id))
        expect(ownerMembership!.role).to.equal("OWNER")
        expect(
            await quickBooksDb
                .select()
                .from(quickBooksConnectionsTable)
                .where(eq(quickBooksConnectionsTable.id, connection!.id)),
        ).to.have.length(0)
        const [checkoutAfter] = await paymentsDb
            .select()
            .from(checkoutSessionsTable)
            .where(eq(checkoutSessionsTable.id, checkout!.id))
        expect(checkoutAfter!.userId).to.equal(null)
        const [clientAfter] = await cfoDb
            .select()
            .from(cfoMembershipsTable)
            .where(eq(cfoMembershipsTable.id, clientMembership!.id))
        expect(clientAfter!.invitedByUserId).to.equal(null)
        const [inviteAfter] = await cfoDb
            .select()
            .from(cfoInvitesTable)
            .where(eq(cfoInvitesTable.id, cfoInvite!.id))
        expect(inviteAfter!.status).to.equal("REVOKED")
    })

    it("promotes no viewer: a project only viewers are left in stays, ownerless", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        await joinTeam(owner, member)
        const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }
        const [project] = await projectDb
            .insert(projectsTable)
            .values({ name: "Read-only", status: "ACTIVE", createdByUserId: member.user.id })
            .returning()
        await projectDb.insert(projectMembershipsTable).values([
            { projectId: project!.id, userId: member.user.id, role: "OWNER" },
            { projectId: project!.id, userId: owner.user.id, role: "VIEWER" },
        ])

        expect(await deleteAccount(this, memberPrincipal)).to.equal("OK")

        const [after] = await projectDb.select().from(projectsTable).where(eq(projectsTable.id, project!.id))
        // Kept, and createdBy never moves to a viewer.
        expect(after!.createdByUserId).to.equal(member.user.id)
        const memberships = await projectDb
            .select()
            .from(projectMembershipsTable)
            .where(eq(projectMembershipsTable.projectId, project!.id))
        expect(memberships.map((row) => [row.userId, row.role])).to.deep.equal([[owner.user.id, "VIEWER"]])
        // Still readable by the viewer; the creator shows as a stand-in.
        const response = await executeGql(
            this.apolloServer,
            `query($id: Id!) { project(id: $id) { id createdBy { id displayName account { id } } } }`,
            { id: project!.id },
            owner.principal,
        )
        if (response.body.kind !== "single") throw new Error("Unexpected incremental response.")
        expect(response.body.singleResult.errors).to.equal(undefined)
        expect(response.body.singleResult.data).to.deep.equal({
            project: {
                id: project!.id,
                createdBy: { id: member.user.id, displayName: "Deleted user", account: null },
            },
        })
    })

    it("promotes the oldest editor in the person's own team over an outside collaborator", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        const outsider = await signIn(randomEmail())
        const viewer = await signIn(randomEmail())
        await joinTeam(owner, member)
        const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }
        const [project] = await projectDb
            .insert(projectsTable)
            .values({ name: "Mixed", status: "ACTIVE", createdByUserId: member.user.id })
            .returning()
        // Oldest first: a viewer, then an editor from another account, then
        // the teammate editor.
        const at = (seconds: number) => new Date(Date.now() - 3_600_000 + seconds * 1000)
        for (const [userId, role, seconds] of [
            [member.user.id, "OWNER", 0],
            [viewer.user.id, "VIEWER", 1],
            [outsider.user.id, "EDITOR", 2],
            [owner.user.id, "EDITOR", 3],
        ] as const) {
            await projectDb
                .insert(projectMembershipsTable)
                .values({ projectId: project!.id, userId, role, rowCreatedAt: at(seconds) })
        }

        expect(await deleteAccount(this, memberPrincipal)).to.equal("OK")

        const roles = Object.fromEntries(
            (
                await projectDb
                    .select()
                    .from(projectMembershipsTable)
                    .where(eq(projectMembershipsTable.projectId, project!.id))
            ).map((row) => [row.userId, row.role]),
        )
        expect(roles).to.deep.equal({
            [viewer.user.id]: "VIEWER",
            [outsider.user.id]: "EDITOR",
            [owner.user.id]: "OWNER",
        })
        const [after] = await projectDb.select().from(projectsTable).where(eq(projectsTable.id, project!.id))
        expect(after!.createdByUserId).to.equal(owner.user.id)
    })

    it("promotes an outside editor when nobody from the person's team is an editor", async function () {
        const deleting = await signIn(randomEmail())
        const outsider = await signIn(randomEmail())
        const [project] = await projectDb
            .insert(projectsTable)
            .values({ name: "Shared", status: "ACTIVE", createdByUserId: deleting.user.id })
            .returning()
        await projectDb.insert(projectMembershipsTable).values([
            { projectId: project!.id, userId: deleting.user.id, role: "OWNER" },
            { projectId: project!.id, userId: outsider.user.id, role: "EDITOR" },
        ])
        expect(await deleteAccount(this, deleting.principal)).to.equal("OK")
        const [membership] = await projectDb
            .select()
            .from(projectMembershipsTable)
            .where(eq(projectMembershipsTable.projectId, project!.id))
        expect(membership!.role).to.equal("OWNER")
        const [after] = await projectDb.select().from(projectsTable).where(eq(projectsTable.id, project!.id))
        expect(after!.createdByUserId).to.equal(outsider.user.id)
    })

    it("deletes their QuickBooks/Xero connections even when the team continues, revoking live ones", async function () {
        const intuit = new FakeIntuitWrapper()
        setIntuitWrapperForTests(intuit)
        try {
            const owner = await signIn(randomEmail())
            const member = await signIn(randomEmail())
            await joinTeam(owner, member)
            const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }
            await quickBooksDb.insert(quickBooksConnectionsTable).values([
                {
                    realmId: "realm-live",
                    companyName: "Live",
                    mode: "INTUIT",
                    connectedByUserId: member.user.id,
                    accessToken: "access-1",
                    refreshToken: "refresh-1",
                },
                {
                    realmId: "realm-xero",
                    companyName: "Xero sim",
                    mode: "LOCAL",
                    provider: "XERO",
                    connectedByUserId: member.user.id,
                },
            ])
            expect(await deleteAccount(this, memberPrincipal)).to.equal("OK")
            expect(intuit.revokedTokens).to.deep.equal(["refresh-1"])
            for (const userId of [member.user.id, owner.user.id]) {
                expect(
                    await quickBooksDb
                        .select()
                        .from(quickBooksConnectionsTable)
                        .where(eq(quickBooksConnectionsTable.connectedByUserId, userId)),
                ).to.have.length(0)
            }
        } finally {
            setIntuitWrapperForTests(undefined)
        }
    })

    it("deletes a live connection even when Intuit refuses the revocation", async function () {
        const intuit = new FakeIntuitWrapper()
        intuit.revokeError = new Error("status 503")
        setIntuitWrapperForTests(intuit)
        const warn = sinon.stub(console, "warn")
        try {
            const { principal, user } = await signIn(randomEmail())
            await quickBooksDb.insert(quickBooksConnectionsTable).values({
                realmId: "realm-down",
                companyName: "Down",
                mode: "INTUIT",
                connectedByUserId: user.id,
                accessToken: "access-secret",
                refreshToken: "refresh-secret",
            })
            expect(await deleteAccount(this, principal)).to.equal("OK")
            expect(
                await quickBooksDb
                    .select()
                    .from(quickBooksConnectionsTable)
                    .where(eq(quickBooksConnectionsTable.connectedByUserId, user.id)),
            ).to.have.length(0)
            const logged = warn.getCalls().map((call) => String(call.args[0]))
            expect(
                logged.some((line) => line.includes("quickbooks.account_deletion.revoke_failed")),
            ).to.equal(true)
            expect(logged.some((line) => line.includes("secret"))).to.equal(false)
        } finally {
            warn.restore()
            setIntuitWrapperForTests(undefined)
        }
    })

    it("hands nothing over when the planned successor stopped being an owner", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        await joinTeam(owner, member)
        await identityDb.execute(sql`update users set account_role = 'OWNER' where id = ${member.user.id}`)
        const memberPrincipal = { ...member.principal, accountId: owner.user.accountId }
        const kept = await upload(member.user.id)

        // Directly: the re-check refuses once the successor is demoted.
        const plan = await teamService.planAccountDeletion(member.user.id)
        expect(plan.successorUserId).to.equal(owner.user.id)
        await identityDb.execute(sql`update users set account_role = 'MEMBER' where id = ${owner.user.id}`)
        await expectRefused(teamService.assertPlannedSuccessor(member.user.id, plan), "ABORTED")

        // And through deleteMyAccount: demoted right after the plan is made.
        await identityDb.execute(sql`update users set account_role = 'OWNER' where id = ${owner.user.id}`)
        const original = teamService.planAccountDeletion.bind(teamService)
        const stub = sinon.stub(teamService, "planAccountDeletion").callsFake(async (userId: string) => {
            const made = await original(userId)
            await identityDb.execute(
                sql`update users set account_role = 'MEMBER' where id = ${owner.user.id}`,
            )
            return made
        })
        try {
            expect(await deleteAccount(this, memberPrincipal)).to.equal("ABORTED")
        } finally {
            stub.restore()
        }
        const [keptRow] = await storageDb.select().from(uploadsTable).where(eq(uploadsTable.id, kept))
        expect(keptRow!.userId).to.equal(member.user.id)
        expect(await userService.getUserByEmail(member.user.email)).to.not.equal(undefined)
    })

    it("deletes the team's accounting connection with an account nobody else is in", async function () {
        const { principal, user } = await signIn(randomEmail())
        await quickBooksDb
            .insert(quickBooksConnectionsTable)
            .values({ realmId: "realm-2", companyName: "Solo", mode: "LOCAL", connectedByUserId: user.id })
        expect(await deleteAccount(this, principal)).to.equal("OK")
        expect(
            await quickBooksDb
                .select()
                .from(quickBooksConnectionsTable)
                .where(eq(quickBooksConnectionsTable.connectedByUserId, user.id)),
        ).to.have.length(0)
    })

    it("keeps uploads the team's records reference, moved to the successor; deletes the rest", async function () {
        const owner = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        const kept = await upload(member.user.id)
        const personal = await upload(member.user.id)
        const result = await storageService.deleteUploadsForAccountDeletion(member.user.id, {
            uploadIds: [kept],
            toUserId: owner.user.id,
        })
        expect(result).to.deep.equal({ deleted: 1, transferred: 1 })
        const [keptRow] = await storageDb.select().from(uploadsTable).where(eq(uploadsTable.id, kept))
        expect(keptRow!.userId).to.equal(owner.user.id)
        expect(
            await storageDb.select().from(uploadsTable).where(eq(uploadsTable.id, personal)),
        ).to.have.length(0)
    })

    it("revokes the person's pending invitations before deleting anything", async function () {
        const owner = await signIn(randomEmail())
        const other = await signIn(randomEmail())
        const member = await signIn(randomEmail())
        await joinTeam(owner, member)
        await identityDb.execute(sql`update users set account_role = 'OWNER' where id = ${member.user.id}`)
        const invite = async (accountId: string, email: string, invitedByUserId: string) =>
            (
                await identityDb
                    .insert(accountInvitationsTable)
                    .values({
                        accountId,
                        email: email.toLowerCase(),
                        invitedByUserId,
                        tokenHash: crypto.randomUUID(),
                        expiresAt: new Date(Date.now() + 60_000),
                        status: "PENDING",
                    })
                    .returning()
            )[0]!
        // One they sent (someone could join their team mid-deletion), one
        // sent to them (they could move to another account mid-deletion),
        // and one the other owner sent, which stays.
        const sent = await invite(owner.user.accountId, randomEmail(), member.user.id)
        const received = await invite(other.user.accountId, member.user.email, other.user.id)
        const unrelated = await invite(owner.user.accountId, randomEmail(), owner.user.id)

        const plan = await teamService.planAccountDeletion(member.user.id)
        expect(plan).to.deep.equal({
            accountId: owner.user.accountId,
            accountDeleted: false,
            successorUserId: owner.user.id,
        })
        const statusOf = async (id: string) =>
            (
                await identityDb
                    .select()
                    .from(accountInvitationsTable)
                    .where(eq(accountInvitationsTable.id, id))
            )[0]!.status
        expect(await statusOf(sent.id)).to.equal("REVOKED")
        expect(await statusOf(received.id)).to.equal("REVOKED")
        expect(await statusOf(unrelated.id)).to.equal("PENDING")
    })

    it("deletes a user a sign-in on another device got for the identity while the deletion ran", async function () {
        const { principal, user } = await signIn(randomEmail())
        // Between the user's deletion and the identity's, another device's
        // fresh sign-in provisions a new user (and account) for the identity.
        const original = builtinAuthService.deleteIdentity.bind(builtinAuthService)
        let raced = false
        const stub = sinon
            .stub(builtinAuthService, "deleteIdentity")
            .callsFake(async (authSubject: string) => {
                if (!raced) {
                    raced = true
                    await userService.linkOrCreateUserForAuthSubject({
                        authSubject,
                        email: user.email,
                        idempotencyKey: `race-${crypto.randomUUID()}`,
                    })
                }
                return await original(authSubject)
            })
        try {
            expect(await deleteAccount(this, principal)).to.equal("OK")
        } finally {
            stub.restore()
        }
        expect(raced).to.equal(true)
        expect(await userService.getUserByAuthSubject(principal.authSubject)).to.equal(undefined)
        expect(await userService.getUserByEmail(user.email)).to.equal(undefined)
    })
})

async function expectRefused(promise: Promise<unknown>, status: string): Promise<void> {
    try {
        await promise
    } catch (error) {
        expect(error).to.be.instanceOf(RpcError)
        expect((error as RpcError).status).to.equal(status)
        return
    }
    throw new Error(`expected a ${status} refusal`)
}
