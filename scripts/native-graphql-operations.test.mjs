// The phone apps' GraphQL operations are written by hand (no codegen, no
// client library: the thin-starter dependency diet, Dec 2026). This test is
// what codegen used to guarantee: every operation document in the iOS and
// Android apps is valid against the backend schema in this checkout (Graphql/**/*.gql),
// so a renamed field, a changed argument or a missing fragment fails CI
// instead of the shipped app.
//
// Run: node --test scripts/native-graphql-operations.test.mjs

import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildSchema, parse, validate } from "graphql"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const IOS_OPERATIONS = "ios/App/GraphQL/GraphQLOperations.swift"
const ANDROID_OPERATIONS = "android/app/src/main/kotlin/com/baseapp/android/graphql/GraphQLOperations.kt"

function* gqlFiles(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
    )) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) yield* gqlFiles(full)
        else if (entry.name.endsWith(".gql")) yield full
    }
}

/** The backend schema, composed the way the server composes it: every .gql under Graphql/. */
function backendSchema() {
    const sdl = [...gqlFiles(path.join(root, "Graphql"))].map((file) => readFileSync(file, "utf8")).join("\n")
    return buildSchema(sdl)
}

/** Every Swift multi-line string literal ("""…""") in a file. */
export function swiftDocuments(source) {
    return [...source.matchAll(/"""\n([\s\S]*?)\n\s*"""/g)].map((match) => match[1])
}

/** Every Kotlin raw string ("""…""") in a file, with the `${'$'}` escape read as `$`. */
export function kotlinDocuments(source) {
    return swiftDocuments(source).map((document) => document.replaceAll("${'$'}", "$"))
}

/** Each operation document with the fragments it spreads (transitively) appended. */
export function operationsWithFragments(documents, file) {
    const fragments = new Map()
    for (const doc of documents) {
        const name = doc.match(/^\s*fragment\s+(\w+)\s+on\b/)?.[1]
        if (name) fragments.set(name, doc)
    }
    return documents
        .filter((doc) => /^\s*(query|mutation|subscription)\b/.test(doc))
        .map((doc) => {
            const included = new Set()
            const pending = [doc]
            while (pending.length > 0) {
                for (const [, name] of pending.pop().matchAll(/\.\.\.\s*(\w+)/g)) {
                    if (included.has(name)) continue
                    included.add(name)
                    assert.ok(fragments.has(name), `fragment ${name} is spread but not defined in ${file}`)
                    pending.push(fragments.get(name))
                }
            }
            return [doc, ...[...included].map((name) => fragments.get(name))].join("\n")
        })
}

for (const [platform, file, documents] of [
    ["iOS", IOS_OPERATIONS, swiftDocuments],
    ["Android", ANDROID_OPERATIONS, kotlinDocuments],
]) {
    const present = existsSync(path.join(root, file))
    test(
        `every ${platform} operation document is valid against the backend schema`,
        { skip: present ? false : `no ${platform} app in this checkout` },
        () => {
            const schema = backendSchema()
            const operations = operationsWithFragments(
                documents(readFileSync(path.join(root, file), "utf8")),
                file,
            )
            assert.ok(
                operations.length >= 10,
                `expected the app's operations in ${file}, found ${operations.length}`,
            )
            for (const document of operations) {
                assert.doesNotMatch(document, /\$\{/, `a Kotlin template left in a document:\n${document}`)
                const errors = validate(schema, parse(document))
                assert.deepEqual(
                    errors.map((error) => error.message),
                    [],
                    `invalid against Graphql/**/*.gql (${file}):\n${document}`,
                )
            }
        },
    )
}

test("a document with a field the schema lacks is caught", () => {
    const schema = backendSchema()
    const [document] = operationsWithFragments(
        swiftDocuments('"""\nquery Q {\n  currentUser { id noSuchField }\n}\n  """'),
        "inline",
    )
    assert.notEqual(validate(schema, parse(document)).length, 0)
})

test("a Kotlin document reads its escaped variables as GraphQL variables", () => {
    const [document] = kotlinDocuments(
        '"""\n        mutation M(${\'$\'}input: DeleteUploadInput!) {\n          deleteUpload(input: ${\'$\'}input)\n        }\n        """',
    )
    assert.equal(validate(backendSchema(), parse(document)).length, 0)
})
