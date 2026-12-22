import assert from "node:assert/strict"
import { test } from "node:test"
import { findAndLists, lintWorkflow } from "./lint-workflow-shell.mjs"

const andHits = (script) =>
    findAndLists(
        script
            .trim()
            .split("\n")
            .map((l) => l.trim()),
    ).map((h) => h.text)

test("flags a non-final && list (the failure of `a` would be ignored by set -e)", () => {
    assert.equal(andHits("npm test && node check.mjs\necho done").length, 1)
    assert.equal(andHits("cd ios && bundle install && fastlane\ntar x").length, 1)
})

test("flags && joined across a backslash continuation", () => {
    assert.equal(andHits("npm test \\\n  && node check.mjs\necho done").length, 1)
})

test("the final line is judged by its own exit status", () => {
    assert.deepEqual(andHits("echo hi\nnpm test && node check.mjs"), [])
})

test("allows a test guard, conditions, subshells, quotes and heredocs", () => {
    assert.deepEqual(andHits("[ -f x ] && echo yes\necho done"), [])
    assert.deepEqual(andHits("if a && b; then\n  echo\nfi\necho done"), [])
    assert.deepEqual(andHits("(cd d && make)\necho done"), [])
    assert.deepEqual(andHits('echo "a && b"\necho done'), [])
    assert.deepEqual(andHits("docker run img bash -c 'a\n&& b'\necho done"), [])
    assert.deepEqual(andHits("cat <<EOF\na && b\nEOF\necho done"), [])
    assert.deepEqual(andHits("for i in 1 2; do [ -f f ] && break; sleep 1; done\necho done"), [])
})

test("a guard followed by more commands is still flagged", () => {
    assert.equal(andHits("[ -f x ] && cd d && make\necho done").length, 1)
})

test("an inline `# ci-lint: allow` opts a line out", () => {
    assert.deepEqual(andHits("a && b # ci-lint: allow\necho done"), [])
})

const wf = (extra) =>
    `name: t\non: push\n${extra}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          a | tee log\n          echo done\n`

test("requires defaults: run: shell: bash when a workflow has run steps", () => {
    assert.equal(lintWorkflow(wf("")).length, 1)
    assert.deepEqual(lintWorkflow(wf("defaults:\n  run:\n    shell: bash\n")), [])
})

test("reports the source line of an && hit", () => {
    const y = `defaults:\n  run:\n    shell: bash\njobs:\n  j:\n    steps:\n      - run: |\n          x && y\n          z\n`
    assert.equal(lintWorkflow(y)[0].line, 8)
})
