/**
 * Sample values for every email template (kernel and app), for the email
 * snapshot tests and scripts/render-emails.ts. The kernel owns them:
 * src/Services/Mail/MailSamples.ts, which kernel refreshes keep current. Keep
 * this file a re-export; give your own templates samples in
 * AppMailTemplates.ts (`appMailSamples`).
 */
export * from "../../src/Services/Mail/MailSamples.js"
