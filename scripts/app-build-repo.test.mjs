// Invariants of the platform build repository's workflows
// (.github/app-build-repo/): the platform controls every cost lever and
// every secret of a build it charges for. See .github/app-build-repo/README.md.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const load = (path) => ({
    text: readFileSync(join(root, path), "utf8"),
    doc: parse(readFileSync(join(root, path), "utf8")),
})

const cases = [
    {
        file: ".github/app-build-repo/workflows/ios-build.yml",
        mirror: ".github/workflows/ios-build.yml",
        runner: "macos-15",
        timeout: 40,
        // The project's code runs in the first job; it sees the checkout
        // token alone. Signing is the second job (tests below).
        secrets: ["CHECKOUT_TOKEN"],
    },
    {
        file: ".github/app-build-repo/workflows/android-build.yml",
        mirror: ".github/workflows/android-build.yml",
        runner: "ubuntu-latest",
        timeout: 30,
        secrets: ["CHECKOUT_TOKEN", "ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD"],
    },
]

// The only actions the build repository may run, pinned to commits.
const ALLOWED_ACTIONS = new Set([
    "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683",
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
    "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
    "actions/setup-java@c5195efecf7bdfc987ee8bae7a71cb8b11521c00",
])

/** A step with the build repository's differences removed: action versions, and the ./app prefix of paths. */
const comparable = (step) => ({
    name: step.name ?? null,
    uses: step.uses ? step.uses.split("@")[0] : null,
    run: step.run ?? null,
    env: step.env ?? null,
    with: step.with
        ? Object.fromEntries(
              Object.entries(step.with).map(([key, value]) => [
                  key,
                  typeof value === "string" ? value.replace(/^app\//, "") : value,
              ]),
          )
        : null,
})

/** The job that runs the project's code: the only job, or iOS's "archive". */
const projectJob = (doc) => doc.jobs.archive ?? Object.values(doc.jobs)[0]

for (const c of cases) {
    test(`${c.file}: dispatch only, fixed runner and timeout for the project's job`, () => {
        const { doc } = load(c.file)
        assert.deepEqual(Object.keys(doc.on), ["workflow_dispatch"])
        const jobs = Object.values(doc.jobs)
        assert.equal(jobs.length, c.file.includes("ios-build") ? 2 : 1)
        const job = projectJob(doc)
        assert.equal(job["runs-on"], c.runner)
        assert.equal(job["timeout-minutes"], c.timeout)
        assert.equal(job.strategy, undefined, "no matrix: one job per build")
        assert.ok(
            Object.keys(doc.on.workflow_dispatch.inputs).length <= 10,
            "workflow_dispatch accepts at most 10 inputs",
        )
    })

    test(`${c.file}: the run token can do nothing; secrets only from the per-build environment`, () => {
        const { doc } = load(c.file)
        assert.deepEqual(doc.permissions, {})
        const job = projectJob(doc)
        assert.equal(job.permissions, undefined)
        assert.equal(job.environment, "build-${{ inputs.build_id }}")
        const text = JSON.stringify(job)
        const used = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1])
        assert.deepEqual([...new Set(used)].sort(), [...c.secrets].sort())
        assert.ok(!/secrets\.GITHUB_TOKEN|github\.token/.test(text))
    })

    test(`${c.file}: the project is checked out at the pinned commit without persisted credentials`, () => {
        const { doc } = load(c.file)
        const job = projectJob(doc)
        const checkout = job.steps[0]
        assert.match(checkout.uses, /^actions\/checkout@/)
        assert.equal(checkout.with.repository, "${{ inputs.repository }}")
        assert.equal(checkout.with.ref, "${{ inputs.commit }}")
        assert.equal(checkout.with.token, "${{ secrets.CHECKOUT_TOKEN }}")
        assert.equal(checkout.with["persist-credentials"], false)
        assert.equal(job.steps.filter((step) => step.uses?.startsWith("actions/checkout")).length, 1)
    })

    test(`${c.file}: customer-supplied inputs never reach a script except through env`, () => {
        const { doc } = load(c.file)
        for (const step of Object.values(doc.jobs).flatMap((job) => job.steps)) {
            if (typeof step.run === "string") {
                assert.ok(
                    !step.run.includes("${{"),
                    `expression spliced into a script in step "${step.name}"`,
                )
            }
        }
    })

    test(`${c.file}: only allow-listed actions pinned to a commit, and no caches`, () => {
        const { doc, text } = load(c.file)
        for (const step of Object.values(doc.jobs).flatMap((job) => job.steps)) {
            if (step.uses) {
                assert.ok(ALLOWED_ACTIONS.has(step.uses), `action not allowed or not pinned: ${step.uses}`)
                assert.equal(step.with?.cache, undefined, `cache input on ${step.uses}`)
            }
            assert.ok(!/cache/i.test(step.uses ?? ""), "no cache action")
        }
        assert.ok(
            !/actions\/cache|cache:/.test(text),
            "no cache anywhere: a cache would carry one build's files into another's",
        )
    })

    test(`${c.file}: one run per build at a time (concurrency group on build_id, never cancelling a running build)`, () => {
        const { doc } = load(c.file)
        assert.deepEqual(doc.concurrency, {
            group: "app-build-${{ inputs.build_id }}",
            "cancel-in-progress": false,
        })
        assert.match(
            doc["run-name"],
            /build \$\{\{ inputs\.build_id \}\}$/,
            "the run-name ends with the build id (the platform finds the run by it)",
        )
    })

    test(`${c.file}: nothing is pip-installed into the runner's system Python`, () => {
        // The runner images' Python is externally managed (PEP 668) and
        // refuses it: every iOS build failed this way on 2026-12-09. Install
        // into a virtual environment (see the "Stamp app icon" step).
        for (const path of [c.file, c.mirror]) {
            for (const step of Object.values(load(path).doc.jobs).flatMap((job) => job.steps)) {
                for (const line of (step.run ?? "").split("\n")) {
                    assert.ok(
                        !/^\s*(python3? -m pip|pip3?) install/.test(line),
                        `${path} step "${step.name}" pip-installs into the system Python: ${line.trim()}`,
                    )
                }
            }
        }
    })

    test(`${c.file}: each build step is the project's own step (same command, env and inputs)`, () => {
        const ours = projectJob(load(c.file).doc).steps.slice(1).map(comparable)
        const theirs = projectJob(load(c.mirror).doc).steps.slice(1).map(comparable)
        assert.deepEqual(ours, theirs)
    })
}

// --- iOS: signing runs in a second job, on a fresh runner, with Spaceboy's code only ---

const IOS = ".github/app-build-repo/workflows/ios-build.yml"
const SIGN_DIR = ".github/app-build-repo/ios-sign"
const SIGN_SECRETS = [
    "ASC_ISSUER_ID",
    "ASC_KEY_ID",
    "ASC_KEY_P8",
    "APPLE_TEAM_ID",
    "APPLE_DIST_P12_BASE64",
    "APPLE_DIST_P12_PASSWORD",
    "APPLE_PROFILE_BASE64",
]

test(`${IOS}: two jobs whose timeouts add up to the 60 minutes a build reserves`, () => {
    const { doc } = load(IOS)
    assert.deepEqual(Object.keys(doc.jobs), ["archive", "sign"])
    assert.equal(doc.jobs.sign.needs, "archive")
    assert.equal(doc.jobs.sign["runs-on"], "macos-15")
    assert.equal(doc.jobs.archive["timeout-minutes"] + doc.jobs.sign["timeout-minutes"], 60)
})

test(`${IOS}: the archive job never sees a signing secret or the App Store Connect key`, () => {
    const archive = JSON.stringify(load(IOS).doc.jobs.archive)
    for (const name of SIGN_SECRETS) {
        assert.ok(!archive.includes(name), `${name} reaches the job that runs the project's code`)
    }
})

test(`${IOS}: the sign job has its own environment, the signing secrets, and reads only this repository`, () => {
    const { sign } = load(IOS).doc.jobs
    assert.equal(sign.environment, "build-${{ inputs.build_id }}--sign")
    assert.deepEqual(sign.permissions, { contents: "read" })
    const used = [...JSON.stringify(sign).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1])
    assert.deepEqual([...new Set(used)].sort(), [...SIGN_SECRETS].sort())
})

test(`${IOS}: the sign job runs no project code (its own scripts at its own commit; the archive is data)`, () => {
    const { sign } = load(IOS).doc.jobs
    const text = JSON.stringify(sign)
    assert.ok(
        !/inputs\.repository|inputs\.commit|CHECKOUT_TOKEN/.test(text),
        "the sign job must not check out the project",
    )
    assert.equal(sign.defaults, undefined)
    const checkout = sign.steps[0]
    assert.match(checkout.uses, /^actions\/checkout@/)
    assert.equal(checkout.with.repository, undefined, "this repository, not the project's")
    assert.equal(checkout.with.ref, "${{ github.sha }}")
    assert.equal(checkout.with["sparse-checkout"], "ios-sign")
    assert.equal(checkout.with["persist-credentials"], false)
    for (const step of sign.steps) {
        const run = step.run ?? ""
        assert.ok(
            !/(^|\s)app\//.test(run) && step["working-directory"] !== "app",
            `step "${step.name}" reaches into the project checkout`,
        )
        if (/bundle |fastlane/.test(run)) {
            assert.equal(
                step["working-directory"],
                "platform/ios-sign",
                `step "${step.name}" runs a Gemfile or Fastfile that is not Spaceboy's`,
            )
        }
        for (const line of run
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)) {
            assert.ok(
                /^(sudo xcode-select |python3 -I platform\/ios-sign\/|platform\/ios-sign\/|bundle config set --local frozen true$|bundle install --quiet$|bundle exec fastlane ios upload$)/.test(
                    line,
                ),
                `step "${step.name}" runs something other than Spaceboy's scripts: ${line}`,
            )
        }
    }
})

test(`${SIGN_DIR}: the signing scripts never let xcodebuild touch the Apple team, and fastlane is pinned with checksums`, () => {
    const sign = readFileSync(join(root, SIGN_DIR, "sign-and-export.sh"), "utf8")
    const code = sign
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n")
    assert.ok(!/allowProvisioningUpdates|authenticationKey/.test(code))
    assert.match(sign, /trap cleanup EXIT/)
    assert.match(sign, /security delete-keychain/)
    assert.match(sign, /<string>manual<\/string>/)
    const lock = readFileSync(join(root, SIGN_DIR, "Gemfile.lock"), "utf8")
    assert.match(lock, /^CHECKSUMS$/m)
    assert.match(lock, /^ {2}fastlane \(= ?2\.242\.0\)$/m)
})

test(`${IOS}: the result artifact is named per build and never fails the run`, () => {
    // The archive job (project code) shares the run's artifact store: a
    // fixed name could be pre-created to fail a step the platform answers for.
    const { sign } = load(IOS).doc.jobs
    const publish = sign.steps.find((step) => step.name === "Publish result artifact")
    assert.ok(publish, "the sign job publishes its result")
    assert.equal(publish.with.name, "testflight-result-${{ inputs.build_id }}")
    assert.equal(publish["continue-on-error"], true)
})

test(`${IOS}: the public TestFlight link is opened only when the platform says so`, () => {
    const { doc } = load(IOS)
    const input = doc.on.workflow_dispatch.inputs.public_testflight
    assert.equal(input.required, false)
    assert.equal(input.default, "false", "off unless the platform passes true")
    const upload = doc.jobs.sign.steps.find((step) => step.name === "Upload to TestFlight via fastlane")
    assert.equal(upload.env.SPACEBOY_PUBLIC_TESTFLIGHT, "${{ inputs.public_testflight }}")
    const fastfile = readFileSync(join(root, SIGN_DIR, "fastlane/Fastfile"), "utf8")
    const lane = fastfile.slice(fastfile.indexOf("lane :upload"), fastfile.indexOf("\nend\n"))
    // Without the opt-in: internal upload, then out of the lane before any
    // external distribution, beta group or public link.
    const gate = lane.indexOf("unless public_testflight?")
    const leave = lane.indexOf("next", gate)
    assert.ok(gate > 0 && leave > gate, "the lane checks public_testflight? first")
    for (const external of [
        "distribute_external: true",
        "groups: [PUBLIC_GROUP_NAME]",
        "ensure_public_link(bundle_id)",
    ]) {
        assert.ok(lane.indexOf(external) > leave, `${external} is reached only with the opt-in`)
    }
    assert.match(
        fastfile,
        /def public_testflight\?\n\s+ENV\.fetch\("SPACEBOY_PUBLIC_TESTFLIGHT", "false"\) == "true"/,
    )
    const internal = fastfile.slice(fastfile.indexOf("def internal_upload_options"))
    assert.match(internal, /distribute_external: false/)
    assert.ok(
        !/groups:/.test(internal.slice(0, internal.indexOf("\nend"))),
        "no beta groups for internal uploads",
    )
})
