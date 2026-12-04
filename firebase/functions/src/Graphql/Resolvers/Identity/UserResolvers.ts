import { GqlResolvers } from "../../../../generated/GraphqlResolverTypes.js"
import { resetTestPersonaSession } from "../../../Services/Identity/TestSession.js"
import { userService } from "../../../Services/Identity/UserService.js"
import { RpcError } from "../../../Utils/RpcError.js"
import { memberOnly, operatorOnly, ownData, RootFieldAuthorization } from "../../GraphqlAuthorization.js"

export const userResolvers: GqlResolvers = {
    Query: {
        currentUser: async (_parent, _args, context) => {
            const userId = context.principal?.userId
            if (userId === undefined) {
                throw new RpcError("UNAUTHENTICATED", "The request has no authenticated application user.")
            }
            return await context.userDataloader.load(userId)
        },

        users: async (_parent, { input }) => {
            return await userService.listUsers({
                connection: input.connection,
                filters: input.filters,
            })
        },
    },

    Mutation: {
        createUser: async (_parent, { input }) => {
            return await userService.createUser({
                idempotencyKey: input.idempotencyKey,
                fields: input.fields,
            })
        },

        updateUser: async (_parent, { input }, context) => {
            return await userService.updateUser({
                objectId: input.objectId,
                idempotencyKey: input.idempotencyKey,
                actor: await context.actor(),
                fields: input.fields,
            })
        },

        resetTestPersona: async (_parent, _args, context) => {
            await resetTestPersonaSession(context.principal)
            return true
        },
    },

    User: {
        // Field resolvers hydrate relations via per-request dataloaders; the
        // parent row only carries accountId.
        account: async (user, _args, context) => {
            return await context.accountDataloader.load(user.accountId)
        },
        createdTime: (user) => user.rowCreatedAt,
        avatarUploadId: (user) => user.avatarUploadId ?? undefined,
        // Read loosely: a refreshed project's own Data/Identity/User.ts may not
        // declare the column yet (then personas still never appear in lists).
        isTestPersona: (user) => (user as { isTestPersona?: boolean }).isTestPersona === true,
    },
}

/**
 * Who may call each root field (docs/authorization.md); enforced by the gate
 * in GraphqlServer.ts before any resolver here runs.
 */
export const userAuthorization: RootFieldAuthorization = {
    Query: {
        currentUser: ownData({ guests: true }),
        users: operatorOnly(),
    },
    Mutation: {
        createUser: operatorOnly(),
        updateUser: memberOnly("userService.updateUser: your own user, or an operator"),
        // The caller's own persona user only; TestSession.resetTestPersonaSession
        // refuses anything but a development test session.
        resetTestPersona: ownData(),
    },
}
