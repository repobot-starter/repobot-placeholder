/**
 * The repo's boundary with email delivery. Two callers: the auth kernel's
 * emails (sign-in codes, confirmations, recovery) and the mail kernel
 * (Services/Mail), which all other transactional email goes through.
 *
 * Two transports, chosen per environment by the platform
 * (MailTransport.ts): "smtp" (the platform-provisioned SMTP account, the
 * default) and "gateway" (the platform mail gateway, authenticated with the
 * environment's own MAIL_TOKEN; no shared provider credential in the
 * environment). Under the emulator and in tests a fake records messages.
 */

export interface SendMailRequest {
    toEmail: string
    subject: string
    html: string
    /**
     * The plain-text part. Both kernels always supply one (a message with
     * only an HTML part reads worse to spam filters and not at all in a
     * text-only client); optional so an app's own callers keep compiling.
     */
    text?: string
    /**
     * Extra message headers, for the few a template may set
     * (List-Unsubscribe). Routing and identity headers stay the
     * transport's.
     */
    headers?: Record<string, string>
    /**
     * Overrides the deploy-time SMTP_SENDER_* env (live sender-domain
     * changes). Ignored by the gateway transport: the platform decides the
     * sender there.
     */
    sender?: { email: string; name: string }
}

/** The sign-in email types; the gateway renders each from the project's stored template. */
export type AuthCodeTemplate = "magicLink" | "confirmation" | "recovery"

/**
 * A sign-in email as structured input only: the gateway transport sends
 * this and the platform renders the subject, body, link and sender itself.
 */
export interface SendAuthCodeRequest {
    toEmail: string
    template: AuthCodeTemplate
    /** The six-digit code. */
    code: string
    /** The base64url link token behind the confirmation link. */
    linkToken: string
    /** Where the confirmation link returns to; already validated by the caller. */
    redirectTo?: string
}

export type MailTransportName = "smtp" | "gateway" | "fake"

export interface MailWrapper {
    /**
     * Which transport this is (gateway mode skips the kernel's own quota:
     * the platform counts). Optional so an app's own test doubles keep
     * compiling; absent means SMTP-shaped.
     */
    readonly transport?: MailTransportName
    /** True when a delivery route is configured (SMTP_HOST set, gateway token present, or fake). */
    isConfigured(): boolean
    /**
     * Why this transport cannot send at all as staged (for the server log
     * only), or null when it can try. "Cannot send at all" is a setup
     * fact, the same for every address and every retry: no SMTP host, an
     * SMTP account with no password (the platform no longer hands its
     * shared password to apps), or the gateway asked for without its
     * token. Optional so an app's own test doubles keep compiling.
     */
    setupProblem?(): string | null
    sendMail(request: SendMailRequest): Promise<void>
    /**
     * Present only on the gateway transport: sign-in mail rendered by the
     * platform from structured input. When absent, the auth kernel renders
     * the email itself and calls sendMail (today's SMTP path).
     */
    sendAuthCode?(request: SendAuthCodeRequest): Promise<void>
}
