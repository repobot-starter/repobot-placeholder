// Kernel-owned tables, re-exported in src/Data/ so the drift check
// (drizzle.config.ts globs src/Data/*/*.ts) sees them. This directory is a
// kernel surface (.pristine-manifest.json): a kernel refresh delivers it with
// the migration that creates the tables, so a refreshed project's drift
// check stays green. The tables themselves live in Services/Mail.
export {
    mailDeliveriesTable,
    mailDeliveryEventsTable,
    type MailDeliveryEventRow,
    type MailDeliveryRow,
} from "../../Services/Mail/MailDeliveryTable.js"
