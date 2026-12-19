// The table lives in the Identity service surface (see there); re-exported
// here so the drift check (drizzle.config.ts globs src/Data) sees it.
export { oauthTokensTable, type OAuthTokenRow } from "../../Services/Identity/OAuthTokenTable.js"
