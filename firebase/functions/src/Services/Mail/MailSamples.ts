import { appMailSamples } from "./AppMailTemplates.js"
import type { EmailBrand } from "./EmailLayout.js"
import type { IdentityMailTemplateKey, SendableMailTemplateKey } from "./MailTemplates.js"

/**
 * Invented values for every template in the registry, so each one can be
 * rendered: by the snapshot test (EmailDesignTest.ts) and by anyone who wants
 * to look at a message without sending it. Typed by the registry's keys: a
 * new template does not compile until it has a sample here, so it cannot ship
 * without a snapshot. Nothing here is a real person, company or order. The
 * app's own templates bring their samples with them (AppMailTemplates.ts
 * `appMailSamples`).
 *
 * Kernel-owned (Services/Mail), so a kernel that adds a template brings its
 * sample in the same refresh. test/Mail/EmailSamples.ts re-exports this
 * module; before contract v14 the samples lived there, which a refresh never
 * replaces, so a new kernel template broke the project's type check.
 */
export const sampleMailVariables: Record<
    SendableMailTemplateKey | IdentityMailTemplateKey,
    Record<string, string>
> = {
    ...appMailSamples,
    purchaseReceipt: {
        productName: "The Lighthouse Letters",
        amountLabel: "$12.00",
        orderReference: "csn_test_a1B2c3D4",
    },
    cfoClientInvite: {
        advisorName: "Mara Okafor",
        siteName: "Northlight Books",
        signInUrl: "https://app.example.test/signin",
    },
    accountInvitation: {
        inviterName: "Mara Okafor",
        inviterEmail: "mara@example.com",
        accountName: "The Okafor house",
        siteName: "Northlight Lists",
        acceptUrl: "https://app.example.test/team?invitation=placeholder-token",
    },
    accessTokenCreated: {
        siteName: "Northlight Lists",
        tokenName: "Nightly export",
        tokenAccess: "read-only",
        expiresDate: "2027-03-11",
        settingsUrl: "https://app.example.test/settings",
    },
    passwordChanged: {
        siteName: "Northlight Lists",
        passwordAction: "changed",
        resetUrl: "https://app.example.test/forgot-password",
    },
    accountDeleted: {
        siteName: "Northlight Lists",
    },
    subscriptionStarted: {
        productName: "Studio plan",
        amountLabel: "$29.00",
        intervalLabel: "month",
        orderReference: "csn_test_e5F6g7H8",
    },
}

/**
 * The values the sign-in templates' Go-template variables take in a rendered
 * sample. The link's token is plainly a placeholder (a real one is 43 random
 * characters, and a random-looking sample trips the secret scan).
 */
export const sampleAuthVariables = {
    token: "482913",
    confirmationUrl: "https://auth.example.test/confirm?token=sample-link-token-for-a-rendered-email",
    siteUrl: "https://app.example.test",
    appName: "Fieldnote",
}

/** A brand with every field set, as a project with a name, an accent, a mark and a company has. */
export const sampleBrand: EmailBrand = {
    name: "Fieldnote",
    accent: "#0f766e",
    accentDark: "#5eead4",
    company: "Northgate Works, Inc.",
    siteUrl: "https://app.example.test",
    mark: { src: "/brand/icon.png", width: 28, height: 28 },
}

/** A project that set nothing: only a name the environment supplied and the starter's accent. */
export const unbrandedSample: EmailBrand = {
    name: "app.example.test",
    accent: "#1f6feb",
}
