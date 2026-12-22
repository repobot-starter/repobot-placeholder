import { validatedEnv } from "../../Utils/Env.js"
import { isEmulator, isTest } from "../../Utils/Environment.js"
import { deployedHttpFunctionNames, deployedProjectId, functionsRegion } from "./WarmUp.js"

/** How long the kick waits for the tick request to be accepted. */
const KICK_TIMEOUT_MS = 2_000

let kickerForTests: (() => void) | undefined

/**
 * Asks for a tick now, so a just-started or just-continued run does not
 * wait for the next 5-minute scheduler tick (docs/jobs.md, "Continuable
 * jobs"). Best effort and never throws: the scheduler tick is the guarantee,
 * the kick only shortens the wait.
 *
 * Deployed: one POST /tick to the app's jobs function with the JOBS_TOKEN,
 * not awaited past KICK_TIMEOUT_MS. Emulator: an in-process tick. Tests:
 * nothing (they tick explicitly), unless a test installs a kicker.
 */
export function kickJobsTick(tick: () => Promise<unknown>): void {
    if (kickerForTests !== undefined) {
        kickerForTests()
        return
    }
    if (isTest()) {
        return
    }
    if (isEmulator()) {
        setImmediate(() => {
            tick().catch((error: unknown) => console.error("The in-process jobs kick failed.", error))
        })
        return
    }
    void postTick().catch((error: unknown) => {
        // An abort after KICK_TIMEOUT_MS is the normal case: the tick goes on.
        if (!(error instanceof Error && error.name === "TimeoutError")) {
            console.warn("The jobs kick failed; the next scheduler tick runs the work.", error)
        }
    })
}

async function postTick(): Promise<void> {
    const token = validatedEnv().JOBS_TOKEN ?? ""
    const projectId = deployedProjectId(process.env)
    const region = functionsRegion(process.env)
    const jobsFunction = (await deployedHttpFunctionNames()).find((name) =>
        name.endsWith("jobs__request__api"),
    )
    if (token === "" || projectId === undefined || region === undefined || jobsFunction === undefined) {
        return
    }
    const response = await fetch(`https://${region}-${projectId}.cloudfunctions.net/${jobsFunction}/tick`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "user-agent": "spaceboy-jobs-kick" },
        signal: AbortSignal.timeout(KICK_TIMEOUT_MS),
    })
    await response.arrayBuffer()
}

/** Test-only: observe kicks instead of dropping them; undefined restores. */
export function setJobsKickerForTests(kicker: (() => void) | undefined): void {
    kickerForTests = kicker
}
