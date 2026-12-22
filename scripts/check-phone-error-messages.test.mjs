import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { checkPhoneErrorMessages } from "./check-phone-error-messages.mjs"

const SCRIPT = fileURLToPath(new URL("./check-phone-error-messages.mjs", import.meta.url))
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const NOTES_MODEL = readFileSync(new URL("./fixtures/NotesModel.swift.txt", import.meta.url), "utf8")

test("the real repository passes", () => {
    const stdout = execFileSync(process.execPath, [SCRIPT, REPO_ROOT], { encoding: "utf8" })
    assert.match(stdout, /OK/)
})

// The observed bug: NotesApp's NotesModel (a field report).
test("the NotesApp NotesModel fails: its catch-alls show a cancellation as text", () => {
    const failures = checkPhoneErrorMessages({ "ios/App/NotesApp/NotesViews.swift": NOTES_MODEL })
    const lines = failures.map((failure) => failure.match(/:(\d+) /)[1])
    // handle(_ error: Error) and signIn's bare catch, both `self.error = error.localizedDescription`.
    assert.deepEqual(lines, ["30", "42"], failures.join("\n"))
    assert.match(failures[0], /ApiError\.message\(for: error\)/)
    // The typed `catch let pd as PDError` (notice = pd.localizedDescription) cannot hold a cancellation.
    assert.ok(!failures.some((failure) => failure.includes("pd.localizedDescription")))
})

test("the same model through ApiError.message(for:) passes", () => {
    const fixed = NOTES_MODEL.replaceAll("error.localizedDescription", "ApiError.message(for: error)")
    assert.deepEqual(checkPhoneErrorMessages({ "ios/App/NotesApp/NotesViews.swift": fixed }), [])
})

test("Kotlin: a catch-all's message into screen state fails; messageFor passes", () => {
    const screen = (body) =>
        [
            "fun load() {",
            "    scope.launch {",
            "        try {",
            "            me = client.me()",
            "        } catch (e: Exception) {",
            `            ${body}`,
            "        }",
            "    }",
            "}",
            "fun handle(e: Throwable) {",
            `    ${body}`,
            "}",
        ].join("\n")
    const file = "android/app/src/main/kotlin/com/example/notesapp/NotesScreen.kt"
    const failures = checkPhoneErrorMessages({
        [file]: screen('error = e.message ?: "Something went wrong."'),
    })
    assert.equal(failures.length, 2, failures.join("\n"))
    assert.match(failures[0], /ApiException\.messageFor\(e\)/)
    assert.deepEqual(
        checkPhoneErrorMessages({ [file]: screen('error = ApiException.messageFor(e, "Sign-in failed.")') }),
        [],
    )
    assert.equal(checkPhoneErrorMessages({ [file]: screen('error = "Failed: $e"') }).length, 2)
})

test("low false positives: logs, locals, typed catches, cancellation checks and tests pass", () => {
    const files = {
        "ios/App/Live/Feed.swift": [
            "do { try await load() } catch {",
            '  print("load failed: \\(error.localizedDescription)")',
            "  let message = String(describing: error)",
            '  logOnce("error:\\(message)", message)',
            "}",
            "do { try await save() } catch let error as ApiError {",
            "  banner = error.userMessage",
            "}",
            "do { try await stream() } catch {",
            "  if Task.isCancelled { return }",
            "  banner = error.localizedDescription",
            "}",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/Feed.kt": [
            "try { load() } catch (e: Exception) {",
            '    Log.w("Feed", "load failed: ${e.message}")',
            '    log("[Live] failed (${e.message ?: e})")',
            "    val message = e.message ?: e.toString()",
            "}",
            "try { save() } catch (e: ApiException) {",
            "    banner = e.userMessage",
            "}",
            "try { save() } catch (e: Exception) {",
            "    if (e is CancellationException) throw e",
            "    banner = e.message",
            "}",
        ].join("\n"),
        "ios/AppTests/FeedTests.swift":
            "do { try await load() } catch { banner = error.localizedDescription }",
        "android/app/src/test/kotlin/com/example/FeedTest.kt":
            "try { x() } catch (e: Exception) { banner = e.message }",
        "ios/App/Api/ApiError.swift":
            "static func f(_ error: Error) -> String { error.localizedDescription }",
    }
    assert.deepEqual(checkPhoneErrorMessages(files), [])
})

test("a cancellation mention that guards nothing does not exempt the block", () => {
    const failures = checkPhoneErrorMessages({
        "ios/App/Feed/FeedModel.swift": [
            "do { try await load() } catch {",
            "  state = .cancelled",
            "  banner = error.localizedDescription",
            "}",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/Feed.kt": [
            "try { load() } catch (e: Exception) {",
            "    val active = job.isActive",
            "    logoutBanner(e.message)",
            "}",
        ].join("\n"),
    })
    assert.equal(failures.length, 2, failures.join("\n"))
})

test("Result failures, getOrElse and an error held in a property are covered", () => {
    const failures = checkPhoneErrorMessages({
        "ios/App/Feed/FeedView.swift": [
            "switch result {",
            "case .success(let rows): self.rows = rows",
            "case .failure(let error):",
            "  banner = error.localizedDescription",
            "}",
            "if case let .failure(err) = result { banner = err.localizedDescription }",
            "var body: some View {",
            "  if let error = vm.error { Text(error.localizedDescription) }",
            '  Text(vm.lastError?.localizedDescription ?? "")',
            "}",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/Feed.kt": [
            "val rows = runCatching { load() }.getOrElse { banner = it.message; emptyList() }",
            'val more = runCatching { load() }.getOrElse { e -> banner = "Failed: $e"; emptyList() }',
        ].join("\n"),
    })
    const lines = failures.map((failure) =>
        failure
            .match(/^(\S+):(\d+) /)
            .slice(1)
            .join(":"),
    )
    assert.deepEqual(
        lines,
        [
            "android/app/src/main/kotlin/com/example/Feed.kt:1",
            "android/app/src/main/kotlin/com/example/Feed.kt:2",
            "ios/App/Feed/FeedView.swift:4",
            "ios/App/Feed/FeedView.swift:6",
            "ios/App/Feed/FeedView.swift:8",
            "ios/App/Feed/FeedView.swift:9",
        ],
        failures.join("\n"),
    )
})
