// The iOS app identity file and how to read it: one definition shared by
// scripts/rename-app.mjs (which writes it) and the AGENTS.md renderer.

export const XCCONFIG = "ios/Project.xcconfig"
/** The scheme a project has before any rename (and the fallback when APP_SCHEME is unset). */
export const DEFAULT_SCHEME = "Development"

export function readXcconfig(text, key) {
    const match = new RegExp(`^${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, "m").exec(text)
    return match ? match[1] : undefined
}
