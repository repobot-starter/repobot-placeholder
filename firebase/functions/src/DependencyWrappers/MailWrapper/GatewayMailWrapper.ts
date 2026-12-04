import { RpcError } from "../../Utils/RpcError.js"
import { suppressTestIdentityMail } from "../../Services/Identity/TestIdentityEmail.js"
import { MailWrapper, SendAuthCodeRequest, SendMailRequest } from "./MailWrapper.js"

/** What the gateway answers for one send (docs/mail.md on the platform). */
export interface GatewaySendResult {
    id?: string
    state: "held" | "redirected" | "sent" | "refused" | "failed"
    reason: string | null
    message: string | null
}

/**
 * A send the gateway did not deliver: a refusal (cap, suppression, policy),
 * a provider failure, or the gateway itself unreachable / not configured.
 * `reason` is the gateway's machine-readable reason (or `unreachable`,
 * `http_<status>`); `detail` is its platform-written sentence, safe to show.
 */
export class MailGatewaySendError extends Error {
    constructor(
        readonly reason: string,
        readonly detail: string,
        readonly httpStatus: number,
    ) {
        super(`Mail gateway did not send (${reason}): ${detail}`)
        this.name = "MailGatewaySendError"
    }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/**
 * The platform mail gateway transport. Authenticates with this
 * environment's own MAIL_TOKEN (Authorization: Bearer); no provider key or
 * shared SMTP password is ever in the environment. The gateway decides the
 * sender: templated mail goes as kind "customer" with no `from`, sign-in
 * mail as kind "auth" with structured input only (it renders the stored
 * template, builds the confirmation link and picks the sign-in sender).
 *
 * No retries: a timeout may mean the gateway already sent. Every outcome
 * other than delivered (sent / redirected / held for customer mail, sent
 * for sign-in mail) throws MailGatewaySendError.
 */
export class GatewayMailWrapper implements MailWrapper {
    readonly transport = "gateway" as const
    private readonly apiUrl: string
    private readonly token: string
    private readonly fetchImpl: FetchLike
    private readonly timeoutMs: number

    constructor(options: { apiUrl: string; token: string; fetchImpl?: FetchLike; timeoutMs?: number }) {
        this.apiUrl = options.apiUrl.trim().replace(/\/+$/, "")
        this.token = options.token.trim()
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
        this.timeoutMs = options.timeoutMs ?? 30_000
    }

    isConfigured(): boolean {
        return this.apiUrl !== "" && this.token !== ""
    }

    setupProblem(): string | null {
        return this.isConfigured() ? null : "MAIL_API_URL or MAIL_TOKEN is empty"
    }

    async sendMail(request: SendMailRequest): Promise<void> {
        if (suppressTestIdentityMail(request.toEmail, "GatewayMailWrapper")) {
            return
        }
        const result = await this.post({
            kind: "customer",
            to: [request.toEmail],
            subject: request.subject,
            html: request.html,
            ...(request.text !== undefined ? { text: request.text } : {}),
            ...(request.headers !== undefined ? { headers: request.headers } : {}),
        })
        if (result.state === "sent" || result.state === "redirected" || result.state === "held") {
            return
        }
        throw new MailGatewaySendError(result.reason ?? result.state, result.message ?? "", 200)
    }

    async sendAuthCode(request: SendAuthCodeRequest): Promise<void> {
        if (suppressTestIdentityMail(request.toEmail, "GatewayMailWrapper")) {
            return
        }
        const body: Record<string, unknown> = {
            kind: "auth",
            to: [request.toEmail],
            template: request.template,
            code: request.code,
            linkToken: request.linkToken,
        }
        if (request.redirectTo !== undefined) {
            body.redirectTo = request.redirectTo
        }
        const result = await this.post(body)
        if (result.state === "sent") {
            return
        }
        throw new MailGatewaySendError(result.reason ?? result.state, result.message ?? "", 200)
    }

    private async post(body: Record<string, unknown>): Promise<GatewaySendResult> {
        if (!this.isConfigured()) {
            throw new RpcError(
                "FAILED_PRECONDITION",
                "Email delivery is not configured for this environment (MAIL_API_URL or MAIL_TOKEN is empty).",
            )
        }
        let response: Response
        try {
            response = await this.fetchImpl(`${this.apiUrl}/send`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
                redirect: "error",
                signal: AbortSignal.timeout(this.timeoutMs),
            })
        } catch (error) {
            throw new MailGatewaySendError(
                "unreachable",
                error instanceof Error ? error.message : String(error),
                0,
            )
        }
        let parsed: unknown
        try {
            parsed = await response.json()
        } catch {
            parsed = undefined
        }
        if (!response.ok) {
            const error = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error
            throw new MailGatewaySendError(
                typeof error?.code === "string" ? error.code : `http_${response.status}`,
                typeof error?.message === "string" ? error.message : "",
                response.status,
            )
        }
        const result = parsed as Partial<GatewaySendResult> | undefined
        if (result === undefined || typeof result.state !== "string") {
            throw new MailGatewaySendError(
                "invalid_response",
                "The mail gateway answered without a state.",
                response.status,
            )
        }
        return {
            id: result.id,
            state: result.state,
            reason: result.reason ?? null,
            message: result.message ?? null,
        }
    }
}
