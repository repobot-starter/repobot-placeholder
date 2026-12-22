import type { ContinuableJob } from "./ContinuableJob.js"

/**
 * The app's continuable jobs (docs/jobs.md, "Continuable jobs"): long work
 * (a render, a photo batch) that checkpoints and continues across function
 * timeouts. Start one with jobsService.start(name, { key, state }). This
 * file is yours: a kernel update never changes it.
 */
export const continuableJobs: ContinuableJob[] = []
