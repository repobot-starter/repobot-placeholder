// The table lives in the Jobs service surface (see there); re-exported here
// so the drift check (drizzle.config.ts globs src/Data) sees it.
export {
    allJobRunStatuses,
    jobRunsTable,
    type JobRun,
    type JobRunStatus,
    type NewJobRun,
} from "../../Services/Jobs/JobRunsTable.js"
