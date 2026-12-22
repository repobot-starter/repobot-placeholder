import { LiveFrameDelivery, LiveRelayTarget, LiveRelayWrapper } from "./LiveRelayWrapper.js"

export type RecordedLiveRelayCall =
    | { kind: "publish"; publishKey: string; topic: string; data?: unknown }
    | { kind: "disconnectUser"; publishKey: string; userId: string }
    | { kind: "publishBatch"; publishKey: string; topics: string[] }
    | { kind: "publishFrame"; publishKey: string; topic: string; frame: string }

/** Records relay calls instead of making them (tests). */
export class FakeLiveRelayWrapper implements LiveRelayWrapper {
    readonly calls: RecordedLiveRelayCall[] = []
    /** What publishFrame answers (tests set followers to 0 to see a room pause). */
    frameDelivery: LiveFrameDelivery | undefined = { delivered: 1 }

    async publish(target: LiveRelayTarget, request: { topic: string; data?: unknown }): Promise<void> {
        this.calls.push({
            kind: "publish",
            publishKey: target.publishKey,
            topic: request.topic,
            ...(request.data === undefined ? {} : { data: request.data }),
        })
    }

    async publishBatch(target: LiveRelayTarget, topics: readonly string[]): Promise<void> {
        this.calls.push({ kind: "publishBatch", publishKey: target.publishKey, topics: [...topics] })
    }

    async publishFrame(
        target: LiveRelayTarget,
        topic: string,
        frame: string,
        _timeoutMs?: number,
    ): Promise<LiveFrameDelivery | undefined> {
        this.calls.push({ kind: "publishFrame", publishKey: target.publishKey, topic, frame })
        return this.frameDelivery === undefined ? undefined : { ...this.frameDelivery }
    }

    async disconnectUser(target: LiveRelayTarget, userId: string): Promise<void> {
        this.calls.push({ kind: "disconnectUser", publishKey: target.publishKey, userId })
    }

    clear(): void {
        this.calls.length = 0
    }
}
