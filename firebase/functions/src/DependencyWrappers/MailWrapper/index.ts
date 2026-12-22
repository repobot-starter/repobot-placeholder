import { isEmulator, isTest } from "../../Utils/Environment.js"
import { suppressTestIdentityMail } from "../../Services/Identity/TestIdentityEmail.js"
import { FakeMailWrapper } from "./FakeMailWrapper.js"
import { GatewayMailWrapper } from "./GatewayMailWrapper.js"
import { resolveMailTransport } from "./MailTransport.js"
import {
    MailDelivery,
    MailSendLookup,
    MailSendReceipt,
    MailSendStatus,
    MailTransportName,
    MailWrapper,
    SendAuthCodeRequest,
    SendMailRequest,
} from "./MailWrapper.js"
import { SmtpMailWrapper } from "./SmtpMailWrapper.js"

export * from "./FakeMailWrapper.js"
export * from "./GatewayMailWrapper.js"
export * from "./MailTransport.js"
export * from "./MailWrapper.js"
export * from "./SmtpMailWrapper.js"

let instance: MailWrapper | undefined

/**
 * Whatever transport is in use (including one a test substitutes), test
 * identities never receive mail: the guard drops them before the wrapper.
 */
class TestIdentityMailGuard implements MailWrapper {
    readonly transport?: MailTransportName
    readonly sendAuthCode?: (request: SendAuthCodeRequest) => Promise<void>
    readonly sendStatus?: (lookup: string | MailSendLookup) => Promise<MailSendStatus>
    readonly sendMailWithReceipt?: (request: SendMailRequest) => Promise<MailSendReceipt>

    constructor(private readonly inner: MailWrapper) {
        this.transport = inner.transport
        if (inner.sendStatus !== undefined) {
            this.sendStatus = (lookup: string | MailSendLookup): Promise<MailSendStatus> =>
                inner.sendStatus!(lookup)
        }
        if (inner.sendMailWithReceipt !== undefined) {
            this.sendMailWithReceipt = async (request: SendMailRequest): Promise<MailSendReceipt> => {
                if (suppressTestIdentityMail(request.toEmail, "getMailWrapper")) {
                    return { delivery: "delivered", id: null, idempotencyKey: request.idempotencyKey ?? "" }
                }
                return await inner.sendMailWithReceipt!(request)
            }
        }
        // Present only when the transport has it (the gateway): the auth
        // kernel picks its sign-in mail path by this method's presence.
        if (inner.sendAuthCode !== undefined) {
            this.sendAuthCode = async (request: SendAuthCodeRequest): Promise<void> => {
                if (suppressTestIdentityMail(request.toEmail, "getMailWrapper")) {
                    return
                }
                await inner.sendAuthCode!(request)
            }
        }
    }

    isConfigured(): boolean {
        return this.inner.isConfigured()
    }

    setupProblem(): string | null {
        return this.inner.setupProblem?.() ?? null
    }

    async sendMail(request: SendMailRequest): Promise<MailDelivery | void> {
        if (suppressTestIdentityMail(request.toEmail, "getMailWrapper")) {
            return
        }
        return await this.inner.sendMail(request)
    }
}

/**
 * The mail sender the auth and mail kernels use. Deployed: the platform
 * mail gateway when the platform staged MAIL_TRANSPORT=gateway with this
 * environment's token, else SMTP exactly as before (MailTransport.ts). An
 * in-memory fake under the emulator and in tests. Always behind the
 * test-identity guard.
 */
export function getMailWrapper(): MailWrapper {
    if (instance === undefined) {
        instance = isEmulator() || isTest() ? new FakeMailWrapper() : createDeployedMailWrapper()
    }
    return new TestIdentityMailGuard(instance)
}

/** The deployed transport for the given env (exported for tests). */
export function createDeployedMailWrapper(env: NodeJS.ProcessEnv = process.env): MailWrapper {
    if (resolveMailTransport(env) === "gateway") {
        return new GatewayMailWrapper({
            apiUrl: env.MAIL_API_URL ?? "",
            token: env.MAIL_TOKEN ?? "",
            from: env.MAIL_FROM ?? "",
        })
    }
    return new SmtpMailWrapper()
}

/** Test-only: substitutes a wrapper (pass undefined to restore the default). */
export function setMailWrapperForTests(wrapper: MailWrapper | undefined): void {
    instance = wrapper
}
