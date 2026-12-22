// The tables live in the Identity service surface (see there); re-exported
// here so the drift check (drizzle.config.ts globs src/Data) sees them.
export {
    accessTokenEventsTable,
    accessTokensTable,
    type AccessToken,
    type AccessTokenEvent,
} from "../../Services/Identity/AccessTokenTable.js"
