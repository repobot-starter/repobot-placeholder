import React from "react"
import { projectManifest } from "../../Config/projectManifest"
import * as styles from "./BlankPage.styles.css"

/**
 * The blank starter: the first page every new project shows, until the app
 * has a real home. It says plainly what this is: the app's name, that it is
 * live, and that the next step is to tell the agent what to build, with a
 * small link to the Spaceboy console. The copy-free page before it (one
 * blinking cursor, no text) read to people as a broken deploy.
 */

const PLATFORM_SITE_HOST = /^([a-z0-9-]+)\.(?:dev-sites|sites)\.spaceboy\.ai$/

function currentHostname(): string {
    return typeof window === "undefined" ? "" : window.location.hostname
}

/** "dog-doobies" -> "Dog Doobies". */
function titleFromSlug(slug: string): string {
    return slug
        .split("-")
        .filter(Boolean)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ")
}

/**
 * The app's name: the project's siteName when set; else, on a Spaceboy
 * site host, its slug (the project's name as created); else a neutral
 * fallback.
 */
export function blankAppName(hostname: string = currentHostname()): string {
    const siteName = projectManifest.marketing?.siteName?.trim()
    if (siteName) return siteName
    const slug = PLATFORM_SITE_HOST.exec(hostname)?.[1]
    if (slug) return titleFromSlug(slug)
    return "Your app"
}

/** The console the project lives in: development sites belong to the development console. */
export function blankConsoleUrl(hostname: string = currentHostname()): string {
    return hostname.endsWith(".dev-sites.spaceboy.ai")
        ? "https://dev.spaceboy.ai/projects"
        : "https://spaceboy.ai/projects"
}

export default function BlankPage(): React.ReactElement {
    return (
        <main className={styles.page}>
            <div className={styles.column}>
                <h1 className={styles.name}>
                    {blankAppName()}
                    <span className={styles.cursor} aria-hidden="true" />
                </h1>
                <p className={styles.line}>Live on Spaceboy. Tell your agent what to build.</p>
                <a className={styles.link} href={blankConsoleUrl()}>
                    Open the project in the console
                </a>
            </div>
        </main>
    )
}
