import type { AuthStatus } from "@base/core"
import { useSnapshot } from "valtio"
import { runtime } from "./Runtime"

/** The web session: "loading" until the stored session is read, then "signedIn" or "signedOut" ("mfaChallenge" mid sign-in). */
export interface Session {
    status: AuthStatus
    /** Ends the session here and on the server; the app shows its signed-out pages. */
    signOut: () => Promise<void>
}

const signOut = (): Promise<void> => runtime.authClient.signOut()

/**
 * The browser's session, for a page that shows signed-in or signed-out
 * content. Call your API with authenticatedFetch (it attaches the token);
 * never read or store the token yourself.
 */
export function useSession(): Session {
    const auth = useSnapshot(runtime.store.auth)
    return { status: auth.status, signOut }
}
