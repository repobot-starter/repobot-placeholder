#!/usr/bin/env node
// Byte-compared fixtures must be invisible to prettier. A golden file the web,
// iOS, Android and backend tests compare byte for byte breaks all four the
// moment the pre-commit hook (or `prettier --write`) reformats one copy.
//
// A fixture is "byte-compared" when the same JSON file name is committed in
// two or more test directories (dotfiles such as .pristine-manifest.json are
// machine-written and skipped). Each such file, and every `*.golden.json`,
// must be ignored through .prettierignore. Run: node scripts/check-fixture-format.mjs
import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const TEST_DIRS = [
    "web/app/tests/",
    "ios/AppTests/",
    "android/app/src/test/",
    "firebase/functions/test/",
]

/** Files that must be ignored by the formatter: copies of one name across test dirs, plus *.golden.json. */
export function byteComparedFixtures(files) {
    const tests = files.filter(
        (file) =>
            file.endsWith(".json") &&
            !path.posix.basename(file).startsWith(".") &&
            TEST_DIRS.some((dir) => file.startsWith(dir)),
    )
    const byName = new Map()
    for (const file of tests) {
        const name = path.posix.basename(file)
        byName.set(name, [...(byName.get(name) ?? []), file])
    }
    return tests.filter(
        (file) => file.endsWith(".golden.json") || byName.get(path.posix.basename(file)).length > 1,
    )
}

function main() {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
        .split("\n")
        .filter(Boolean)
    const prettier = path.join(root, "node_modules/.bin/prettier")
    const unprotected = byteComparedFixtures(files).filter((file) => {
        const info = JSON.parse(
            execFileSync(prettier, ["--file-info", file], { cwd: root, encoding: "utf8" }),
        )
        return info.ignored !== true
    })
    if (unprotected.length > 0) {
        console.error(
            `Byte-compared fixtures the formatter would rewrite:\n${unprotected.map((f) => `  ${f}`).join("\n")}`,
        )
        console.error("Add them (or a pattern such as **/<name>.json) to .prettierignore.")
        process.exit(1)
    }
    console.log("Every byte-compared fixture is ignored by prettier.")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
