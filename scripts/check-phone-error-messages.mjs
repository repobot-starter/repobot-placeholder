// Phone screens must not show a cancelled call as an error.
//
// The class: NotesApp (a field report) showed "Can't reach
// NotesApp right now" just after a successful sign-in. Two requests for
// /api/me raced; SwiftUI cancelled the losing view's `.task`, and the
// agent's model turned every caught error, cancellation included, into its
// offline banner. The same happens on Android when a screen's coroutine
// scope is cancelled inside `catch (e: Exception)`.
//
// The one pattern: route a caught error through the kernel helper, which
// answers nil for a cancellation and the offline text only when the device
// really is offline:
//
//     } catch { banner = ApiError.message(for: error) }                 // iOS
//     catch (e: Exception) { banner = ApiException.messageFor(e) }      // Android
//
// The rule: in a phone source file, a catch-all error (a bare `catch`,
// `catch let x`, `catch let x as Error|URLError|NSError`, a parameter typed
// `Error`; Kotlin `catch (x: Exception|Throwable|IOException|...)`, a
// `Throwable`/`Exception` parameter, `onFailure { x -> }`) turned into text
// (`x.localizedDescription`, `"\(x)"`, `String(describing: x)`;
// `x.message`, `x.localizedMessage`, `x.toString()`, `"$x"`) on a line that
// does not call `message(for:` / `messageFor(` is a failure; so is any
// `<something>error.localizedDescription` (`Text(vm.error.localizedDescription)`),
// `case .failure(let error)` and `getOrElse { it.message }`. Typed catches
// (`catch let e as PDError`, `catch (e: ApiException)`) cannot hold a
// cancellation and pass; so do logging lines (print, log, Logger, Log.x,
// fatalError, throw), local declarations, and a line after a condition in
// its block that handles a cancellation first (`if Task.isCancelled { return }`,
// `if (e is CancellationException) throw e`).
//
// Run: node scripts/check-phone-error-messages.mjs [repoRoot]

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCAN_ROOTS = ["ios", "android/app/src"]
const SWIFT_SOURCE = /^ios\/(?!.*Tests?\/).*\.swift$/
const KOTLIN_SOURCE = /^android\/app\/src\/(?!test\/|androidTest\/).*\.kt$/
/* The helpers themselves. */
const SANCTIONED = [/^ios\/App\/Api\//, /^android\/app\/src\/[^/]+\/kotlin\/(?:.+\/)?api\//]

const ROUTED = /\bmessage\(for:|\bmessageFor\(/
const LOGGING =
    /\b(?:print|debugPrint|NSLog|os_log|fatalError|assertionFailure|preconditionFailure|XCTFail|println|log(?:Once|Error|Warning|Warn|Debug|Info|Event)?|logger|Logger|Log\.[a-z]+|Timber\.[a-z]+)\s*[.(]|\bthrow\b|^\s*\/\//
/* A local (`let message = String(describing: error)`) is text, not yet a screen: the kernel feeds such locals to logs. */
const DECLARATION = /^\s*(?:(?:guard|if)\s+)?(?:let|var|val)\s[^{]*$/
/* A condition, earlier in the same block, that returns or rethrows on a cancellation. */
const CANCELLATION_GUARD =
    /\b(?:if|guard|when)\b[^\n]*(?:Task\.isCancelled|\bisCancellation\(|\bis\s+CancellationError\b|\bis\s+CancellationException\b|!\s*(?:\w+\.)?isActive\b)/

/* Types a catch-all binding may carry; anything narrower cannot be a cancellation. */
const SWIFT_GENERAL_TYPE = /^(?:any\s+)?(?:Error|URLError|NSError)\??$/
const KOTLIN_GENERAL_TYPE = /^(?:Exception|Throwable|IOException|RuntimeException|CancellationException)\??$/

const FIX = {
    swift:
        "Show `ApiError.message(for: error)` instead: it is nil for a cancelled call (CancellationError, " +
        "URLError.cancelled), which SwiftUI causes whenever a view's .task goes away, and the offline text only " +
        "for a real connectivity error. `} catch { banner = ApiError.message(for: error) }` (ios/App/Api/ApiError.swift).",
    kotlin:
        "Show `ApiException.messageFor(e)` instead: it is null for a cancelled call (CancellationException, " +
        "OkHttp's Canceled), which happens whenever a screen's scope goes away, and the offline text only for a " +
        "real connectivity error. `catch (e: Exception) { banner = ApiException.messageFor(e) }` (.../api/ApiException.kt).",
}

/**
 * Pure core, exercised by the test: given file contents keyed by
 * repo-relative POSIX path, return the list of failure messages.
 */
export function checkPhoneErrorMessages(files) {
    const failures = []
    for (const [relativePath, source] of Object.entries(files)) {
        if (SANCTIONED.some((pattern) => pattern.test(relativePath))) continue
        const language = SWIFT_SOURCE.test(relativePath)
            ? "swift"
            : KOTLIN_SOURCE.test(relativePath)
              ? "kotlin"
              : null
        if (!language) continue
        const lines = source.split("\n")
        const code = blankComments(source)
        const flagged = new Set()
        const cleared = new Set() // lines a cancellation guard already covers
        const flag = (index, guardFrom) => {
            const line = lines[index]
            if (flagged.has(index) || cleared.has(index)) return
            if (ROUTED.test(line) || LOGGING.test(line) || DECLARATION.test(line)) return
            if (CANCELLATION_GUARD.test(code.slice(guardFrom, offsetOfLine(source, index)))) {
                cleared.add(index)
                return
            }
            flagged.add(index)
            failures.push(
                `${relativePath}:${index + 1} — a caught error shown as text without the cancellation check. ` +
                    `${FIX[language]}\n    ${line.trim()}`,
            )
        }
        for (const { name, from, to } of catchAllBindings(code, language)) {
            const shown = textOf(name, language)
            for (let index = lineOf(source, from); index <= lineOf(source, to); index++) {
                if (shown.test(lines[index])) flag(index, from)
            }
        }
        if (language === "swift") {
            // An error held in a property or optional: `Text(vm.error.localizedDescription)`.
            const typed = typedNames(code)
            for (const match of code.matchAll(/\b((?:\w+\??\.)*)(\w*[eE]rror)\??\.localizedDescription\b/g)) {
                if (!match[1] && typed.has(match[2])) continue
                flag(lineOf(source, match.index), enclosingOpen(code, match.index))
            }
        }
    }
    return failures.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
}

/** Each catch-all binding: its name and the source range of the block it is visible in. */
function catchAllBindings(code, language) {
    const bindings = []
    const add = (name, openBrace) => {
        const close = matchingBrace(code, openBrace)
        if (close > openBrace) bindings.push({ name, from: openBrace, to: close })
    }
    if (language === "swift") {
        // catch { / catch let x { / catch let x as T {  (a `where` clause is fine)
        for (const match of code.matchAll(
            /\bcatch\b(?:\s+let\s+(\w+)(?:\s+as\s+([\w.? ]+?))?)?(?:\s+where\b[^{]*)?\s*\{/g,
        )) {
            if (/\bcatch\s+(?:is|\.)/.test(match[0])) continue
            if (match[2] && !SWIFT_GENERAL_TYPE.test(match[2].trim())) continue
            add(match[1] ?? "error", match.index + match[0].length - 1)
        }
        // func f(_ error: Error) {   (also `any Error`, `Error?`)
        for (const match of code.matchAll(/\bfunc\s+\w+\s*(?:<[^>]*>)?\s*\(([^)]*)\)[^{]*\{/g)) {
            for (const param of match[1].matchAll(/(?:\w+\s+)?(\w+)\s*:\s*((?:any\s+)?\w+\??)/g)) {
                if (SWIFT_GENERAL_TYPE.test(param[2])) add(param[1], match.index + match[0].length - 1)
            }
        }
        // { error in   /   { [weak self] error in   (a closure handed an error)
        for (const match of code.matchAll(
            /\{\s*(?:\[[^\]]*\]\s*)?\(?(error|err)(?:\s*:\s*(?:any\s+)?Error\??)?\)?\s+in\b/g,
        )) {
            add(match[1], match.index)
        }
        // case .failure(let error):  /  case let .failure(error):  /  if case .failure(let error) = r {
        for (const match of code.matchAll(
            /\.failure\(\s*let\s+(\w+)\s*\)|\blet\s+\.failure\(\s*(\w+)\s*\)/g,
        )) {
            const end = endOfLine(code, match.index)
            const open = code.indexOf("{", match.index)
            const name = match[1] ?? match[2]
            if (open !== -1 && open < end && /=/.test(code.slice(match.index, open))) add(name, open)
            else bindings.push({ name, from: match.index, to: caseEnd(code, end) })
        }
    } else {
        for (const match of code.matchAll(/\bcatch\s*\(\s*(\w+)\s*:\s*([\w.?]+)\s*\)\s*\{/g)) {
            if (KOTLIN_GENERAL_TYPE.test(match[2].split(".").pop()))
                add(match[1], match.index + match[0].length - 1)
        }
        // fun f(error: Throwable) {   and   fun f(error: Throwable) = ...  (to the end of the line)
        for (const match of code.matchAll(/\bfun\s+(?:<[^>]*>\s*)?[\w.]+\s*\(([^)]*)\)[^{=\n]*(\{|=)/g)) {
            for (const param of match[1].matchAll(/(\w+)\s*:\s*([\w.?]+)/g)) {
                if (!KOTLIN_GENERAL_TYPE.test(param[2].split(".").pop())) continue
                const at = match.index + match[0].length - 1
                if (match[2] === "{") add(param[1], at)
                else bindings.push({ name: param[1], from: at, to: endOfLine(code, at) })
            }
        }
        // onFailure { e ->   onError = { error ->   .catch { e ->   getOrElse { it.message }   (or `it`)
        for (const match of code.matchAll(
            /\b(?:onFailure|onError|catch|getOrElse|recover|recoverCatching)\b\s*(?:=\s*)?(?:\([^)]*\)\s*)?\{(\s*(\w+)(?:\s*:\s*[\w.?]+)?\s*->)?/g,
        )) {
            if (/\bcatch\s*\(/.test(match[0])) continue
            add(match[2] ?? "it", match.index + match[0].indexOf("{"))
        }
    }
    return bindings
}

/** A line that turns the binding into text. */
function textOf(name, language) {
    const id = name.replace(/[$]/g, "\\$")
    return language === "swift"
        ? new RegExp(
              `\\b${id}\\.localizedDescription\\b|\\\\\\(\\s*${id}\\s*\\)|String\\(describing:\\s*${id}\\b`,
          )
        : new RegExp(
              `\\b${id}\\??\\.(?:message|localizedMessage)\\b|\\b${id}\\??\\.toString\\(\\)|\\$\\{?${id}\\b(?!\\.)|\\$\\{${id}\\??\\.(?:message|localizedMessage)\\b`,
          )
}

/** Comments become spaces (lengths and newlines kept), so braces in them never count. */
function blankComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
        .replace(/\/\/[^\n]*/g, (comment) => " ".repeat(comment.length))
}

/** Names bound to a specific error type (`catch let e as PDError`, `if let e = error as? AuthError`). */
function typedNames(code) {
    const names = new Set()
    for (const match of code.matchAll(/\blet\s+(\w+)\s+as\s+([\w.]+)/g)) {
        if (!SWIFT_GENERAL_TYPE.test(match[2])) names.add(match[1])
    }
    for (const match of code.matchAll(/\blet\s+(\w+)\s*=\s*[\w.]+\s+as[?!]\s*([\w.]+)/g)) {
        if (!SWIFT_GENERAL_TYPE.test(match[2])) names.add(match[1])
    }
    return names
}

/** The `{` of the innermost block around `at` (0 at the top level). */
function enclosingOpen(code, at) {
    let depth = 0
    for (let index = at - 1; index >= 0; index--) {
        if (code[index] === "}") depth++
        else if (code[index] === "{" && depth-- === 0) return index
    }
    return 0
}

/** Where a `switch` case's body ends: the next case at its level, or the switch's `}`. */
function caseEnd(code, from) {
    let depth = 0
    for (let index = from; index < code.length; index++) {
        if (code[index] === "{") depth++
        else if (code[index] === "}" && depth-- === 0) return index
        else if (
            depth === 0 &&
            code[index] === "\n" &&
            /^\s*(?:case\b|default\s*:|@unknown)/.test(code.slice(index + 1, index + 40))
        )
            return index
    }
    return code.length - 1
}

function offsetOfLine(source, line) {
    let offset = 0
    for (let index = 0; index < line; index++) offset = source.indexOf("\n", offset) + 1
    return offset
}

function matchingBrace(code, open) {
    let depth = 0
    for (let index = open; index < code.length; index++) {
        if (code[index] === "{") depth++
        else if (code[index] === "}" && --depth === 0) return index
    }
    return -1
}

function endOfLine(code, from) {
    const end = code.indexOf("\n", from)
    return end === -1 ? code.length - 1 : end
}

function lineOf(source, offset) {
    let line = 0
    for (
        let index = source.indexOf("\n");
        index !== -1 && index < offset;
        index = source.indexOf("\n", index + 1)
    )
        line++
    return line
}

function* walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "build") continue
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) yield* walk(fullPath)
        else yield fullPath
    }
}

function main() {
    const repoRoot = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const files = {}
    for (const scanRoot of SCAN_ROOTS) {
        const absoluteRoot = path.join(repoRoot, ...scanRoot.split("/"))
        if (!existsSync(absoluteRoot)) continue
        for (const filePath of walk(absoluteRoot)) {
            const relativePath = path.relative(repoRoot, filePath).split(path.sep).join("/")
            if (SWIFT_SOURCE.test(relativePath) || KOTLIN_SOURCE.test(relativePath)) {
                files[relativePath] = readFileSync(filePath, "utf8")
            }
        }
    }
    const failures = checkPhoneErrorMessages(files)
    if (failures.length > 0) {
        console.error("[check-phone-error-messages] FAIL:\n")
        for (const failure of failures) console.error(failure + "\n")
        process.exit(1)
    }
    console.log(
        "[check-phone-error-messages] OK - phone screens show caught errors through message(for:) / messageFor.",
    )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main()
}
