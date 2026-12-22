/**
 * The repo's boundary with the platform's live relay (docs/live.md). One
 * caller: the live kernel (Services/Live/LiveService.ts).
 *
 * Both calls present the environment's LIVE_PUBLISH_KEY. Neither ever
 * throws: live updates are best effort, a failed publish costs pages one
 * refetch at their next reconnect, and the write that triggered it has
 * already committed.
 */
export interface LiveRelayTarget {
    /** The relay's base URL, no trailing slash. */
    url: string
    publishKey: string
}

/** What the relay answered for one room frame. */
export interface LiveFrameDelivery {
    /** Streams the frame was written to: 0 means nobody follows the room. */
    delivered: number
    tier?: "FREE" | "PUBLISHED"
    /** The relay answered and refused it (a limit, a bad key): nobody got it. */
    refused?: string
}

export interface LiveRelayWrapper {
    /** POST /publish: `data` absent sends "changed"; present, a message with rows. */
    publish(target: LiveRelayTarget, request: { topic: string; data?: unknown }): Promise<void>
    /**
     * POST /publish {"publishes": [...]}: "changed" on every topic in one
     * call (in chunks of LIVE_RELAY_MAX_BATCH). The relay charges only
     * topics someone follows, answers each on its own, and owes a refused
     * one a `resync`.
     */
    publishBatch(target: LiveRelayTarget, topics: readonly string[]): Promise<void>
    /**
     * POST /publish of one live room frame (base64 text) as data: what the
     * relay answers, the followers it reached and the environment's tier
     * (FREE or PUBLISHED, from relays that send it), or undefined when it
     * was refused or failed (logged, never thrown: the next tick sends the
     * whole frame again).
     */
    publishFrame(
        target: LiveRelayTarget,
        topic: string,
        frame: string,
        /** Give up after this long (default: the relay call's 3 s). */
        timeoutMs?: number,
    ): Promise<LiveFrameDelivery | undefined>
    /** POST /control: closes the user's streams in this environment, so they reconnect through liveTicket. */
    disconnectUser(target: LiveRelayTarget, userId: string): Promise<void>
}
