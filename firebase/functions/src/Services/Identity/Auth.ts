// `auth`: the one door an app's own code uses for sign-in questions. Who is
// calling, test users and their sign-in links, the site's address. Read this
// file, never the engine behind it (BuiltinAuth/, PrincipalService.ts).
// `spaceboy api auth` prints the same calls with examples.
import { randomUUID } from "node:crypto"
import type { Request } from "express"
import { RpcError } from "../../Utils/RpcError.js"
import { builtinAuthService } from "./BuiltinAuth/BuiltinAuthService.js"
import { principalService } from "./PrincipalService.js"
import { requestClientFor } from "./RequestClient.js"
import { userService } from "./UserService.js"

/** The signed-in caller of a request. */
export interface AuthUser {
    userId: string
    email: string
    /** The caller's team; undefined only for local test subjects. */
    accountId: string | undefined
    /** An anonymous (guest) session. */
    isGuest: boolean
    /** The identity's subject (the token's `sub`). */
    authSubject: string
}

/** A test user made by auth.createTestUser. */
export interface TestUser {
    userId: string
    email: string
    /** null when the password sign-in method is off (authMethods). */
    password: string | null
    /** Send as `Authorization: Bearer <token>`. */
    token: string
    refreshToken: string
    /** Opens the app signed in as this user (single use, 10 minutes). */
    signInUrl: string
}

export const auth = {
    /**
     * The caller of an Express request. No or bad token: RpcError
     * UNAUTHENTICATED (401). Guests pass with isGuest: true unless
     * `guests: false`, which answers them PERMISSION_DENIED (403).
     */
    async requireUser(request: Request, options: { guests?: boolean } = {}): Promise<AuthUser> {
        const user = await auth.optionalUser(request)
        if (user === undefined) {
            throw new RpcError("UNAUTHENTICATED", "Sign in first.")
        }
        if (user.isGuest && options.guests === false) {
            throw new RpcError("PERMISSION_DENIED", "Sign in with an account first.")
        }
        return user
    },

    /** The caller, or undefined without an Authorization header. A bad token still throws. */
    async optionalUser(request: Request): Promise<AuthUser | undefined> {
        const principal = await principalService.principalFromAuthorizationHeader(
            request.headers.authorization,
            {
                client: requestClientFor(request),
            },
        )
        if (principal?.userId === undefined) {
            return undefined
        }
        return {
            userId: principal.userId,
            email: principal.email,
            accountId: principal.accountId,
            isGuest: principal.isGuest === true,
            authSubject: principal.authSubject,
        }
    },

    /**
     * DEVELOPMENT ONLY. A signed-in test user, safe to call again with the
     * same address: a test address (name@example.com, name@anything.test)
     * returns the same user with a fresh session and link. Another address
     * that has an account is ALREADY_EXISTS. Without a password one is made;
     * with the password method off, passing one is FAILED_PRECONDITION.
     */
    async createTestUser(request: { email?: string; password?: string } = {}): Promise<TestUser> {
        const email = request.email ?? `test-${randomUUID().slice(0, 8)}@example.com`
        const made = await builtinAuthService.createOrReuseTestUser({ email, password: request.password })
        const user = await userService.getUserByAuthSubject(made.identity.id)
        if (user === undefined) {
            throw new RpcError("INTERNAL", "The test user's app user was not created.")
        }
        return {
            userId: user.id,
            email: made.identity.email ?? email,
            password: made.password,
            token: made.session.accessToken,
            refreshToken: made.session.refreshToken,
            signInUrl: signInUrlFor(made.linkToken),
        }
    },

    /**
     * DEVELOPMENT ONLY. A one-time sign-in link for an existing account at a
     * test address. `redirectTo`: a page on the app's site (default its home).
     * `ttlSeconds`: 600 by default, at most 3600.
     */
    async createSignInLink(request: {
        email: string
        redirectTo?: string
        ttlSeconds?: number
    }): Promise<string> {
        const token = await builtinAuthService.createSignInLinkToken(request)
        return signInUrlFor(token, request.redirectTo)
    },
}

/**
 * An absolute URL on the app's own site, for links in mail and messages:
 * siteUrl("/runs/1") → "https://<site>/runs/1".
 */
export function siteUrl(path: string): string {
    const base = (process.env.APP_BASE_URL ?? "").replace(/\/$/, "")
    if (base === "") {
        throw new RpcError("FAILED_PRECONDITION", "APP_BASE_URL is not configured.")
    }
    return `${base}/${path.replace(/^\//, "")}`
}

/**
 * The site's /auth/confirm forwards to the auth function's GET /confirm;
 * locally (no deployed site) the auth function is called directly.
 */
function signInUrlFor(token: string, redirectTo?: string): string {
    const query =
        `?token=${token}` + (redirectTo === undefined ? "" : `&redirect_to=${encodeURIComponent(redirectTo)}`)
    const deployed = (process.env.DEPLOY_POSTURE ?? "") !== ""
    const authUrl = (process.env.AUTH_PUBLIC_URL ?? "").replace(/\/$/, "")
    return !deployed && authUrl !== "" ? `${authUrl}/confirm${query}` : siteUrl(`/auth/confirm${query}`)
}
