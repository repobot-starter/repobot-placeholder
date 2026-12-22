import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * The design manifest's per-pack `shellChrome` flag: published exactly when
 * the pack's catalog theme pins a `shell` block (a remix derives its
 * base's). The platform's remix engine reads it as positive evidence for
 * keeping the shell/content/ui axes live on templates whose registry TYPE
 * alone would mute them.
 */
const root = path.resolve(__dirname, "../../../..")
const manifestPath = path.join(root, "docs/design-manifest.json")

// The manifest is the kernel's (generate-design-manifest.mjs): a composed starter ships no docs/.
const hasManifest = existsSync(manifestPath)

describe.skipIf(!hasManifest)("design manifest shellChrome", () => {
    const manifest = (hasManifest ? JSON.parse(readFileSync(manifestPath, "utf8")) : { packs: {} }) as {
        packs: Record<string, { remixOf?: string; shellChrome?: boolean }>
    }

    const catalogShell = (key: string): boolean => {
        const catalog = JSON.parse(readFileSync(path.join(root, "packs", key, "catalog.json"), "utf8")) as {
            remixOf?: string
            theme?: { shell?: unknown }
        }
        const effective =
            catalog.remixOf !== undefined
                ? (JSON.parse(
                      readFileSync(path.join(root, "packs", catalog.remixOf, "catalog.json"), "utf8"),
                  ) as { theme?: { shell?: unknown } })
                : catalog
        return effective.theme?.shell !== undefined
    }

    it("mirrors each catalog theme's shell block, resolving remixes to their base", () => {
        for (const [key, pack] of Object.entries(manifest.packs)) {
            expect(pack.shellChrome, key).toBe(catalogShell(key) ? true : undefined)
        }
    })
})
