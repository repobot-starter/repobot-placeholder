// The table lives in the Worker service surface (see there); re-exported
// here so the drift check (drizzle.config.ts globs src/Data) sees it.
export { workerLeaseTable, type WorkerLeaseRow } from "../../Services/Worker/WorkerLeaseTable.js"
