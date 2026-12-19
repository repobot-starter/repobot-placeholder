// docs/adding-a-domain.md is the worked example agents copy file by file,
// so its code must compile as written. This applies every block to a scratch
// copy of the tree (the `(new)` blocks as whole files, the seam `(edit: …)`
// blocks at the places they name), runs codegen, and typechecks the backend
// (src and test) and the web app. A block that no longer compiles fails here
// instead of in an agent's first build.
//
//   node scripts/check-adding-a-domain-doc.mjs           # check (about a minute)
//   node scripts/check-adding-a-domain-doc.mjs --keep    # keep the scratch copy to inspect
//
// Needs `npm ci` (node_modules is linked into the scratch copy, never written).
// The "Shared data" variants are edits of the files above, not applied here.
import { execFileSync, spawnSync } from "node:child_process"
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const docPath = path.join(repoRoot, "docs", "adding-a-domain.md")
const keep = process.argv.includes("--keep")

/** Every fenced block with its `file:` label: { lang, file, mode ("new" | "edit"), note, body, section }. */
export function parseDocBlocks(markdown) {
    const blocks = []
    const lines = markdown.split("\n")
    let section = ""
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index]
        if (line.startsWith("## ")) {
            section = line.slice(3).trim()
        }
        const fence = /^```(\w*)\s*$/.exec(line)
        if (!fence) {
            continue
        }
        const end = lines.indexOf("```", index + 1)
        if (end < 0) {
            throw new Error(`Unclosed code block at line ${index + 1}`)
        }
        const body = lines.slice(index + 1, end)
        const label = /^(?:\/\/|--|#)\s*file:\s*(\S+)\s+\((new|edit)\b[:]?\s*(.*)\)\s*$/.exec(body[0] ?? "")
        blocks.push({
            line: index + 1,
            lang: fence[1],
            section,
            file: label?.[1],
            mode: label?.[2],
            note: label?.[3] ?? "",
            body: (label ? body.slice(1) : body).join("\n") + "\n",
        })
        index = end
    }
    return blocks
}

/** Inserts `text` after the first line matching `anchor` in `file`; fails loudly when the seam moved. */
function insertAfter(root, file, anchor, text) {
    const full = path.join(root, file)
    const source = readFileSync(full, "utf8")
    const lines = source.split("\n")
    const at = lines.findIndex((line) => anchor.test(line))
    if (at < 0) {
        throw new Error(`${file}: no line matches ${anchor}; the doc's seam edit no longer has a place to go`)
    }
    lines.splice(at + 1, 0, text.replace(/\n$/, ""))
    writeFileSync(full, lines.join("\n"))
}

/** The seam edits the doc makes, applied the way its notes say. */
const seamEdits = {
    "firebase/functions/src/Data/TablePrefix.ts": (root, body) =>
        insertAfter(root, "firebase/functions/src/Data/TablePrefix.ts", /tablePrefixByName.*=\s*{\s*$/, body),
    "Graphql/Core/Schema.gql": (root, body) => {
        for (const type of ["Query", "Mutation"]) {
            const fields = new RegExp(`type ${type} \\{\\n([\\s\\S]*?)\\n\\}`).exec(body)?.[1]
            if (!fields) {
                throw new Error(`Schema.gql block: no type ${type} fields`)
            }
            const kept = fields
                .split("\n")
                .filter((line) => !line.trim().startsWith("#"))
                .join("\n")
            insertAfter(root, "Graphql/Core/Schema.gql", new RegExp(`^type ${type} \\{`), kept)
        }
    },
    "firebase/functions/graphql-codegen.yaml": (root, body) => {
        const lines = readFileSync(path.join(root, "firebase/functions/graphql-codegen.yaml"), "utf8").split(
            "\n",
        )
        const at = lines.findIndex((line) => /^\s*mappers:\s*$/.test(line))
        const indent = /^(\s*)/.exec(lines[at + 1] ?? "")?.[1] ?? "    "
        insertAfter(
            root,
            "firebase/functions/graphql-codegen.yaml",
            /^\s*mappers:\s*$/,
            body
                .trim()
                .split("\n")
                .map((line) => indent + line)
                .join("\n"),
        )
    },
    "firebase/functions/src/Graphql/Resolvers/PartiallyResolved.ts": (root, body) => {
        const full = path.join(root, "firebase/functions/src/Graphql/Resolvers/PartiallyResolved.ts")
        const imports = body.split("\n").filter((line) => line.startsWith("import "))
        const rest = body
            .split("\n")
            .filter((line) => !line.startsWith("import "))
            .join("\n")
        writeFileSync(full, `${imports.join("\n")}\n${readFileSync(full, "utf8")}\n${rest}`)
    },
    "firebase/functions/src/Graphql/GraphqlResolvers.ts": (root, body) => {
        const full = path.join(root, "firebase/functions/src/Graphql/GraphqlResolvers.ts")
        // Everything before the first list is the imports.
        const imports = body.split(/\nconst /)[0].trim()
        writeFileSync(full, `${imports}\n${readFileSync(full, "utf8")}`)
        const listEntries = (name) => {
            const list = new RegExp(`const ${name}[^=]*= \\[\\n([\\s\\S]*?)\\n\\]`).exec(body)?.[1]
            if (!list) {
                throw new Error(`GraphqlResolvers.ts block: no ${name} list`)
            }
            return list
                .split("\n")
                .filter((line) => !line.trim().startsWith("//"))
                .join("\n")
        }
        insertAfter(
            root,
            "firebase/functions/src/Graphql/GraphqlResolvers.ts",
            /const domainResolvers = \[\s*$/,
            listEntries("domainResolvers"),
        )
        insertAfter(
            root,
            "firebase/functions/src/Graphql/GraphqlResolvers.ts",
            /const domainAuthorizations: RootFieldAuthorization\[\] = \[\s*$/,
            listEntries("domainAuthorizations"),
        )
    },
    // The page's route and sidebar entry are written by `npm run scaffold:ia`; compiling does not need them.
    "repobot.project.json": () => {},
}

function run(command, args, cwd) {
    const result = spawnSync(command, args, {
        cwd,
        stdio: "inherit",
        env: { ...process.env, PREBUILD_FORCE: "1" },
    })
    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status ?? result.signal})`)
    }
}

function main() {
    const blocks = parseDocBlocks(readFileSync(docPath, "utf8"))
    const code = blocks.filter((block) => block.lang !== "bash")
    const unlabelled = code.filter((block) => block.file === undefined)
    if (unlabelled.length > 0) {
        throw new Error(
            `Code blocks without a "file:" label (lines ${unlabelled.map((block) => block.line).join(", ")}): every block must name its file.`,
        )
    }
    const worked = code.filter((block) => !block.section.startsWith("Shared data"))
    const unknownEdits = worked.filter((block) => block.mode === "edit" && !(block.file in seamEdits))
    if (unknownEdits.length > 0) {
        throw new Error(
            `Teach scripts/check-adding-a-domain-doc.mjs the new seam edit(s): ${unknownEdits.map((block) => block.file).join(", ")}`,
        )
    }

    const scratch = mkdtempSync(path.join(tmpdir(), "adding-a-domain-"))
    try {
        const tracked = execFileSync("git", ["-C", repoRoot, "ls-files", "-z"], {
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
        })
            .split("\0")
            .filter(Boolean)
        for (const file of tracked) {
            const from = path.join(repoRoot, file)
            if (!existsSync(from)) {
                continue
            }
            mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true })
            cpSync(from, path.join(scratch, file), { verbatimSymlinks: true })
        }
        for (const dir of [".", "firebase/functions", "web/core", "web/design-system", "web/app", "client"]) {
            if (existsSync(path.join(repoRoot, dir, "node_modules")) && existsSync(path.join(scratch, dir))) {
                symlinkSync(
                    path.join(repoRoot, dir, "node_modules"),
                    path.join(scratch, dir, "node_modules"),
                    "dir",
                )
            }
        }
        for (const block of worked.filter((entry) => entry.mode === "new")) {
            const target = path.join(scratch, block.file)
            mkdirSync(path.dirname(target), { recursive: true })
            writeFileSync(target, block.body)
        }
        for (const block of worked.filter((entry) => entry.mode === "edit")) {
            seamEdits[block.file](scratch, block.body)
        }
        console.log(
            `adding-a-domain: applied ${worked.length} blocks in ${scratch}; codegen and typecheck...`,
        )
        run("bash", ["firebase/functions/prebuild.sh"], scratch)
        run("bash", ["web/core/prebuild.sh"], scratch)
        run("bash", ["web/app/prebuild.sh"], scratch)
        run(
            path.join(repoRoot, "node_modules/.bin/tsc"),
            ["-p", "firebase/functions/tsconfig.json", "--noEmit"],
            scratch,
        )
        // Not the workspace's incremental typecheck: its build info lives in the linked node_modules.
        run(
            path.join(repoRoot, "node_modules/.bin/tsc"),
            ["-p", "web/app/tsconfig.json", "--noEmit"],
            scratch,
        )
        console.log("adding-a-domain: the worked example compiles as written.")
    } finally {
        if (keep) {
            console.log(`Kept ${scratch}`)
        } else {
            rmSync(scratch, { recursive: true, force: true })
        }
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main()
    } catch (error) {
        console.error(`adding-a-domain: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
    }
}
