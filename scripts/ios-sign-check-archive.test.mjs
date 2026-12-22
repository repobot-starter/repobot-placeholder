// The sign job's archive checker (.github/app-build-repo/ios-sign/
// check_archive.py) against small fixture archives: the project's archive
// is untrusted input on the runner that holds the team's signing key, so
// anything but this build's one app, as plain files, must be refused
// before the key is touched. On macOS the fixture app is ad-hoc signed
// with entitlements, as the archive job's lane signs it; elsewhere the
// entitlement check is skipped by the checker itself.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const checker = join(root, ".github/app-build-repo/ios-sign/check_archive.py")
const BUNDLE = "com.spaceboy.example-devel-abc123"
const TEAM = "ABCDE12345"
const isMac = process.platform === "darwin"

const plist = (entries) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${entries}\n</dict>\n</plist>\n`

/** A fixture .xcarchive tarred as the archive job tars it; returns the tar path. */
function fixture({
    archiveBundle = BUNDLE,
    appBundle = BUNDLE,
    entitlements = "<key>aps-environment</key><string>production</string>",
    extra,
} = {}) {
    const dir = mkdtempSync(join(tmpdir(), "check-archive-"))
    const archive = join(dir, "App.xcarchive")
    const app = join(archive, "Products/Applications/App.app")
    mkdirSync(app, { recursive: true })
    writeFileSync(
        join(archive, "Info.plist"),
        plist(
            `<key>ApplicationProperties</key><dict><key>ApplicationPath</key><string>Applications/App.app</string><key>CFBundleIdentifier</key><string>${archiveBundle}</string></dict>`,
        ),
    )
    writeFileSync(
        join(app, "Info.plist"),
        plist(
            `<key>CFBundleIdentifier</key><string>${appBundle}</string><key>CFBundleExecutable</key><string>App</string><key>CFBundlePackageType</key><string>APPL</string>`,
        ),
    )
    copyFileSync(isMac ? "/usr/bin/true" : process.execPath, join(app, "App"))
    chmodSync(join(app, "App"), 0o755)
    extra?.({ archive, app })
    if (isMac) {
        const entitlementsFile = join(dir, "e.plist")
        writeFileSync(entitlementsFile, plist(entitlements))
        const signed = spawnSync("/usr/bin/codesign", [
            "-f",
            "-s",
            "-",
            "--entitlements",
            entitlementsFile,
            app,
        ])
        assert.equal(signed.status, 0, signed.stderr.toString())
    }
    const tar = join(dir, "unsigned-archive.tar")
    const packed = spawnSync(
        "tar",
        [...(isMac ? ["--no-mac-metadata"] : []), "-C", dir, "-cf", tar, "App.xcarchive"],
        {
            env: { ...process.env, COPYFILE_DISABLE: "1" },
        },
    )
    assert.equal(packed.status, 0, packed.stderr.toString())
    return { dir, tar }
}

function check(tar, dir) {
    return spawnSync("python3", ["-I", checker, tar, join(dir, "out")], {
        env: { PATH: process.env.PATH, APP_BUNDLE_ID: BUNDLE, APPLE_TEAM_ID: TEAM },
        encoding: "utf8",
    })
}

test("this build's one app, as plain files, is accepted and unpacked", () => {
    const { dir, tar } = fixture()
    const result = check(tar, dir)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Archive checked/)
})

test("another bundle id is refused (a project cannot get something else signed as the team)", () => {
    for (const options of [{ archiveBundle: "com.other.app" }, { appBundle: "com.other.app" }]) {
        const { dir, tar } = fixture(options)
        const result = check(tar, dir)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /did not sign this archive/)
    }
})

test("app extensions and nested apps are refused", () => {
    const { dir, tar } = fixture({
        extra: ({ app }) => {
            mkdirSync(join(app, "PlugIns/Share.appex"), { recursive: true })
            writeFileSync(
                join(app, "PlugIns/Share.appex/Info.plist"),
                plist("<key>CFBundleIdentifier</key><string>com.other.share</string>"),
            )
        },
    })
    const result = check(tar, dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /extensions/)
})

test("extension and nested-app folders are refused whatever their case", () => {
    // APFS and the signing tools ignore case: "plugins/Share.APPEX" is an
    // extension as much as "PlugIns/Share.appex" is.
    for (const folder of ["plugins/Share.APPEX", "PLUGINS", "watch/Watch.App", "Nested.APP", "appClips"]) {
        const { dir, tar } = fixture({
            extra: ({ app }) => {
                mkdirSync(join(app, folder), { recursive: true })
                writeFileSync(
                    join(app, folder, "Info.plist"),
                    plist("<key>CFBundleIdentifier</key><string>com.other.share</string>"),
                )
            },
        })
        const result = check(tar, dir)
        assert.equal(result.status, 1, `${folder}: ${result.stdout}`)
        assert.match(result.stderr, /extensions/, folder)
    }
})

test("links in the archive are refused (nothing may point outside it)", () => {
    const { dir, tar } = fixture({ extra: ({ app }) => symlinkSync("/etc/passwd", join(app, "leak")) })
    const result = check(tar, dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /only files and folders/)
})

test("entries outside App.xcarchive are refused", () => {
    const { dir, tar } = fixture()
    writeFileSync(join(dir, "evil.sh"), "echo hi")
    const appended = spawnSync("tar", ["-C", dir, "-rf", tar, "evil.sh"], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
    })
    assert.equal(appended.status, 0)
    const result = check(tar, dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /outside App\.xcarchive/)
})

test(
    "entitlements Spaceboy apps do not use, or another team's identifiers, are refused",
    { skip: !isMac && "codesign is macOS only" },
    () => {
        for (const entitlements of [
            "<key>com.apple.developer.icloud-services</key><array><string>CloudKit</string></array>",
            `<key>application-identifier</key><string>ZZZZZ99999.${BUNDLE}</string>`,
        ]) {
            const { dir, tar } = fixture({ entitlements })
            const result = check(tar, dir)
            assert.equal(result.status, 1, result.stdout)
            assert.match(result.stderr, /entitlements|application-identifier/)
        }
    },
)
