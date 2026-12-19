// The table lives in the Identity service surface (see there); re-exported
// here so the drift check (drizzle.config.ts globs src/Data) sees it.
export { appleTokensTable, type AppleTokenRow } from "../../Services/Identity/AppleTokenTable.js"
