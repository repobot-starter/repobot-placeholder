import { LiveFrameDelivery, LiveRelayTarget, LiveRelayWrapper } from "./LiveRelayWrapper.js"

/** A relay call that has not answered in this time is abandoned (logged, never thrown). */
const RELAY_TIMEOUT_MS = 3000
/** The longest a disconnect waits before a retry, whatever Retry-After says. */
const DISCONNECT_RETRY_MAX_WAIT_MS = 2000
/**
 * Attempts per disconnect. It runs in the background (nothing waits for
 * it), so it can outlast a relay deploy: a draining revision answers 503
 * relay_draining with Retry-After 2, and the next attempt reaches the new one.
 */
export const DISCONNECT_ATTEMPTS = 4

/** Publishes in one relay request (the relay's maxPublishesPerBatch, LiveLimits.ts in the platform). */
export const LIVE_RELAY_MAX_BATCH = 100

/** The relay's data cap on a free development environment (published: 16 KB, LIVE_MAX_DATA_BYTES). */
export const LIVE_FREE_MAX_DATA_BYTES = 8 * 1024
/**
 * After the relay refuses data over 8 KB as payload_too_large (a free
 * development environment), data over 8 KB goes out as "changed" at once
 * for this long, instead of a doomed post first. Re-learned afterwards: the
 * environment may have been published (16 KB) meanwhile.
 */
const FREE_CAP_MEMORY_MS = 10 * 60_000

type Attempt =
    | { ok: true; refused?: string[]; delivery?: LiveFrameDelivery }
    | { ok: false; retryable: boolean; reason: string; code?: string; status?: number; retryAfterMs?: number }

/** Refusals that mean the app is publishing more than its limits allow: messages are being lost. */
const LIMIT_CODES = new Set(["publish_rate_limited", "fanout_budget_exceeded", "free_development_limit"])

/** One error line per refusal code per this interval, so a chatty app cannot flood its own logs. */
const LIMIT_LOG_INTERVAL_MS = 60_000

/** The real relay over HTTPS. Logs never include the key or the data. */
export class HttpLiveRelayWrapper implements LiveRelayWrapper {
    private readonly lastLimitLog = new Map<string, number>()
    private readonly suppressed = new Map<string, number>()
    /** Until when data over LIVE_FREE_MAX_DATA_BYTES goes straight out as "changed" (learned from a refusal). */
    private freeCapUntilMs = 0

    constructor(
        private readonly fetcher: typeof fetch = (...args) => fetch(...args),
        private readonly now: () => number = Date.now,
        /** Waits before a disconnect retry (tests pass one that does not sleep). */
        private readonly wait: (ms: number) => Promise<void> = (ms) =>
            new Promise((resolve) => setTimeout(resolve, ms)),
    ) {}

    /** Best effort: a lost publish costs pages one refetch at their next reconnect. */
    async publish(target: LiveRelayTarget, request: { topic: string; data?: unknown }): Promise<void> {
        const dataBytes =
            request.data === undefined ? 0 : Buffer.byteLength(JSON.stringify(request.data), "utf8")
        const knownOverCap = dataBytes > LIVE_FREE_MAX_DATA_BYTES && this.now() < this.freeCapUntilMs
        const body =
            request.data === undefined || knownOverCap
                ? { topic: request.topic }
                : { topic: request.topic, data: request.data }
        if (knownOverCap) {
            this.logThrottled(
                "warn",
                "over_free_data_cap",
                `[Live] publish ${request.topic}: ${dataBytes} bytes of data is over this environment's ${LIVE_FREE_MAX_DATA_BYTES}-byte cap (free development); sent "changed" without data`,
            )
        }
        let attempt = await this.post(target, "/publish", body)
        if (!attempt.ok && attempt.code === "payload_too_large" && "data" in body) {
            // Over the environment's data cap (8 KB on free development, 16 KB
            // published): followers still learn of the change and refetch.
            if (dataBytes > LIVE_FREE_MAX_DATA_BYTES) {
                // Remember it, so the next large publish skips the doomed post.
                this.freeCapUntilMs = this.now() + FREE_CAP_MEMORY_MS
            }
            this.logThrottled(
                "warn",
                "payload_too_large",
                `[Live] publish ${request.topic}: ${attempt.reason}; sending "changed" without data`,
            )
            attempt = await this.post(target, "/publish", { topic: request.topic })
        }
        if (attempt.ok) {
            return
        }
        if (attempt.code !== undefined && LIMIT_CODES.has(attempt.code)) {
            this.logLimit(attempt.code, `publish ${request.topic}`, attempt.status ?? 0)
        } else {
            console.warn(`[Live] publish ${request.topic} failed: ${attempt.reason}`)
        }
    }

    /** Best effort, like publish: a lost signal costs followers a refetch at their next reconnect or poll. */
    async publishBatch(target: LiveRelayTarget, topics: readonly string[]): Promise<void> {
        for (let start = 0; start < topics.length; start += LIVE_RELAY_MAX_BATCH) {
            const chunk = topics.slice(start, start + LIVE_RELAY_MAX_BATCH)
            const attempt = await this.post(target, "/publish", {
                publishes: chunk.map((topic) => ({ topic })),
            })
            if (!attempt.ok) {
                if (attempt.code !== undefined && LIMIT_CODES.has(attempt.code)) {
                    this.logLimit(attempt.code, `a batch of ${chunk.length}`, attempt.status ?? 0)
                } else {
                    console.warn(`[Live] batch publish of ${chunk.length} failed: ${attempt.reason}`)
                }
                continue
            }
            for (const refused of attempt.refused ?? []) {
                if (LIMIT_CODES.has(refused)) {
                    this.logLimit(refused, "a table signal", 429)
                }
            }
        }
    }

    /** One room frame; never throws (a refusal is logged like a publish's, at most once a minute per code). */
    async publishFrame(
        target: LiveRelayTarget,
        topic: string,
        frame: string,
        timeoutMs?: number,
    ): Promise<LiveFrameDelivery | undefined> {
        const attempt = await this.post(target, "/publish", { topic, data: frame }, timeoutMs)
        if (attempt.ok) {
            return attempt.delivery ?? { delivered: 0 }
        }
        if (attempt.code !== undefined && LIMIT_CODES.has(attempt.code)) {
            this.logLimit(attempt.code, `a frame of ${topic}`, attempt.status ?? 0)
        } else {
            this.logThrottled(
                "warn",
                `frame:${attempt.code ?? "failed"}`,
                `[Live] room frame ${topic} failed: ${attempt.reason}`,
            )
        }
        // An answer means the relay refused it; no answer (a timeout) may still have been delivered.
        return attempt.status === undefined
            ? undefined
            : { delivered: 0, refused: attempt.code ?? `http_${attempt.status}` }
    }

    /**
     * A revocation (sign-out, membership or role change). The kernel starts
     * it in the background (LiveService.disconnectUser), so it may retry
     * for a few seconds without slowing the sign-out: up to
     * DISCONNECT_ATTEMPTS when the relay is busy, draining or unreachable
     * (429, 5xx, timeout, network error), honouring Retry-After up to 2 s.
     * A final failure is logged at error level: the user's open streams then
     * stay open until their forced reconnect (at most 6 minutes), when
     * liveTicket checks them again.
     */
    async disconnectUser(target: LiveRelayTarget, userId: string): Promise<void> {
        const body = { action: "disconnectUser", userId }
        const reasons: string[] = []
        for (let attemptNumber = 1; attemptNumber <= DISCONNECT_ATTEMPTS; attemptNumber++) {
            const attempt = await this.post(target, "/control", body)
            if (attempt.ok) {
                return
            }
            reasons.push(attempt.reason)
            if (!attempt.retryable) {
                console.error(`[Live] disconnect failed: ${attempt.reason}; not retried`)
                return
            }
            if (attemptNumber < DISCONNECT_ATTEMPTS) {
                const backoffMs = 250 * 2 ** (attemptNumber - 1) + Math.floor(Math.random() * 250)
                await this.wait(Math.min(DISCONNECT_RETRY_MAX_WAIT_MS, attempt.retryAfterMs ?? backoffMs))
            }
        }
        console.error(
            `[Live] disconnect failed after ${DISCONNECT_ATTEMPTS} attempts: ${reasons.join("; ")}; the user's open streams stay open until their forced reconnect`,
        )
    }

    /** A warning or error at most once a minute per key, with how many were held back. */
    private logThrottled(level: "warn" | "error", key: string, message: string): void {
        const now = this.now()
        const last = this.lastLimitLog.get(key)
        if (last !== undefined && now - last < LIMIT_LOG_INTERVAL_MS) {
            this.suppressed.set(key, (this.suppressed.get(key) ?? 0) + 1)
            return
        }
        const more = this.suppressed.get(key) ?? 0
        this.lastLimitLog.set(key, now)
        this.suppressed.set(key, 0)
        const line = `${message}${more > 0 ? ` (and ${more} more in the last minute)` : ""}`
        if (level === "warn") {
            console.warn(line)
        } else {
            console.error(line)
        }
    }

    /** One call; never throws and never logs (the caller decides how a failure is reported). */
    private async post(
        target: LiveRelayTarget,
        route: string,
        body: object,
        timeoutMs: number = RELAY_TIMEOUT_MS,
    ): Promise<Attempt> {
        try {
            const response = await this.fetcher(`${target.url}${route}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${target.publishKey}`,
                    "content-type": "application/json",
                },
                // A string body, so fetch sends Content-Length (the relay refuses chunked bodies).
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            })
            if (response.ok) {
                return { ok: true, ...(await batchRefusals(response)) }
            }
            const code = await relayErrorCode(response)
            const retryAfterSeconds = Number(response.headers.get("retry-after"))
            return {
                ok: false,
                retryable: response.status === 429 || response.status >= 500,
                reason: `relay refused: HTTP ${response.status}${code ? ` ${code}` : ""}`,
                status: response.status,
                ...(code !== undefined ? { code } : {}),
                ...(Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                    ? { retryAfterMs: retryAfterSeconds * 1000 }
                    : {}),
            }
        } catch (error) {
            return {
                ok: false,
                retryable: true,
                reason: `relay unreachable: ${error instanceof Error ? error.message : String(error)}`,
            }
        }
    }

    /**
     * Over a limit, messages are dropped and followers miss changes until
     * their next reconnect: an error, at most once a minute per code, with
     * how many were refused since the last line.
     */
    private logLimit(code: string, what: string, status: number): void {
        const now = this.now()
        const last = this.lastLimitLog.get(code)
        if (last !== undefined && now - last < LIMIT_LOG_INTERVAL_MS) {
            this.suppressed.set(code, (this.suppressed.get(code) ?? 0) + 1)
            return
        }
        const more = this.suppressed.get(code) ?? 0
        this.lastLimitLog.set(code, now)
        this.suppressed.set(code, 0)
        console.error(
            `[Live] ${code}: the relay refused ${what} (HTTP ${status})${more > 0 ? ` and ${more} more in the last minute` : ""}. ` +
                "Live messages are being dropped: publish on change, not per frame, and combine changes into one message (`spaceboy api live-game limits`).",
        )
    }
}

/** A batch answer's refused codes, and a single publish's delivery (followers reached, the tier). */
async function batchRefusals(
    response: Response,
): Promise<{ refused?: string[]; delivery?: LiveFrameDelivery }> {
    try {
        const json = (await response.json()) as {
            results?: { refused?: unknown }[]
            delivered?: unknown
            tier?: unknown
        }
        if (typeof json.delivered === "number" && !Array.isArray(json.results)) {
            return {
                delivery: {
                    delivered: json.delivered,
                    ...(json.tier === "FREE" || json.tier === "PUBLISHED" ? { tier: json.tier } : {}),
                },
            }
        }
        if (!Array.isArray(json.results)) {
            return {}
        }
        const refused = json.results
            .map((result) => result.refused)
            .filter((code): code is string => typeof code === "string")
            .map((code) => code.slice(0, 64))
        return refused.length > 0 ? { refused } : {}
    } catch {
        return {}
    }
}

async function relayErrorCode(response: Response): Promise<string | undefined> {
    try {
        const json = (await response.json()) as { error?: { code?: unknown } }
        return typeof json.error?.code === "string" ? json.error.code.slice(0, 64) : undefined
    } catch {
        return undefined
    }
}
