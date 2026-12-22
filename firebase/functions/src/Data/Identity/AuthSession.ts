// The table lives in the Identity service surface (see there); re-exported
// here so the drift check (drizzle.config.ts globs src/Data) sees it.
export { authSessionsTable, type AuthSessionRow } from "../../Services/Identity/AuthSessionTable.js"
