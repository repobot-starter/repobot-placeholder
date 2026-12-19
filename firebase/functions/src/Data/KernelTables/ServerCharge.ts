// Kernel-owned table, re-exported in src/Data/ so the drift check
// (drizzle.config.ts globs src/Data/*/*.ts) sees it. This directory is a
// kernel surface (.pristine-manifest.json): a kernel refresh delivers it with
// the migration that creates the table. The table lives in Services/Payments.
export { serverChargesTable, type ServerChargeRow } from "../../Services/Payments/ServerChargeTable.js"
