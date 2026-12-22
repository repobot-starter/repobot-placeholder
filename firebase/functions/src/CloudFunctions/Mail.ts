// The mail function's HTTP surface lives in the kernel-owned
// Services/Mail/MailEventsHttpApi.ts (docs/mail.md), so kernel fixes reach
// it by refresh; keep this file a re-export.
export * from "../Services/Mail/MailEventsHttpApi.js"
