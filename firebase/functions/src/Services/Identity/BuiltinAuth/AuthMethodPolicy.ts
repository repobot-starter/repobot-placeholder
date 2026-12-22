import { RpcError } from "../../../Utils/RpcError.js"
import { resolveLiveAuthConfig } from "./LiveAuthConfig.js"

/**
 * Which sign-in methods this deploy offers, enforced on the server. The
 * login page only decides what to SHOW; before this policy every endpoint
 * answered regardless, so a deploy that showed email codes only still
 * accepted password sign-ups, password grants and guest sessions from anyone
 * who called the function directly.
 *
 * Source, in order: the live (dashboard) methods when the platform maintains
 * them, else the deploy-time AUTH_METHODS value (comma-separated, the same
 * names as the login surface's VITE_AUTH_METHODS, which is read too when the
 * functions environment carries it), else email codes only. Nothing
 * configured therefore means passwords and guests are refused.
 */
export type GatedAuthMethod = "password" | "anonymous"

const DEFAULT_METHODS = ["email-code"]

/** The deploy-time AUTH_METHODS list in its configured order, deduped; empty when unset. */
function deployTimeAuthMethods(): string[] {
    const names = (process.env.AUTH_METHODS || process.env.VITE_AUTH_METHODS || "")
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== "")
    return [...new Set(names)]
}

/**
 * The methods login surfaces should render, in order (the first form method
 * is the default form): the live (dashboard) methods, else the deploy-time
 * AUTH_METHODS value, which the deployer writes from repobot.deploy.json
 * authMethods. Undefined only when neither is set (a sandbox without the
 * value), so clients keep their build-time list.
 *
 * Served by GET /auth/config. The phone apps compile their own AUTH_METHODS
 * into config files that an edit to repobot.deploy.json never reaches; this
 * runtime answer is what makes their sign-in screen match the web's and the
 * server's (rideshare rehearsal, 22 Dec 2026: password listed first, phones
 * still opened on the email-code form).
 */
export async function displayedAuthMethods(): Promise<string[] | undefined> {
    const live = await resolveLiveAuthConfig()
    if (live?.methods !== undefined && live.methods.length > 0) {
        return live.methods
    }
    const configured = deployTimeAuthMethods()
    return configured.length > 0 ? configured : undefined
}

export async function enabledAuthMethods(): Promise<Set<string>> {
    return new Set((await displayedAuthMethods()) ?? DEFAULT_METHODS)
}

const refusals: Record<GatedAuthMethod, string> = {
    password: "Password sign-in is not enabled for this app.",
    anonymous: "Guest sign-in is not enabled for this app.",
}

/** Throws PERMISSION_DENIED unless the deploy offers the method. */
export async function assertAuthMethodEnabled(method: GatedAuthMethod): Promise<void> {
    if (!(await enabledAuthMethods()).has(method)) {
        throw new RpcError("PERMISSION_DENIED", refusals[method])
    }
}
