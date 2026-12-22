/**
 * A live room's snapshot frame (docs/live.md "Rooms"): the room's declared
 * field list packed into compact binary, sent as base64, one full frame per
 * tick (no deltas: every frame is charged at least 256 B, so a delta would
 * save nothing and would need missed-delta recovery).
 *
 *     header   8 B   flags u8, tick u24, tenths of a second left u16, generation u8, players u8
 *     players  n x   slot u8, ackSeq u16, then the declared `player` fields
 *     meta     1 B   count, then per entry: slot u8 and the declared `meta` fields
 *     events   1 B   count, then per event the declared `event` fields
 *
 * Meta (names, colours, scores) rides round-robin, one slot a tick plus any
 * slot whose meta changed, so a late joiner has every name within
 * `maxPlayers` ticks while a frame stays bounded. Clients decode with the
 * schema the room's `hello` answers (`roomSchemaJson`), so the web, iOS and
 * Android decoders are generic.
 */

/** A field's wire type. Numbers are scaled (value x scale), rounded and clamped to the type's range. */
export type RoomFieldType = "u8" | "i8" | "u16" | "i16" | "u32" | "bool" | "text"

export interface RoomField {
    type: RoomFieldType
    /** Multiplier before rounding (centimetres from metres: 100). */
    scale?: number
    /** text only: the most UTF-8 bytes sent (longer text is cut). */
    max?: number
}

/** The constructors a room's `fields` use. */
export const field = {
    u8: (): RoomField => ({ type: "u8" }),
    i8: (): RoomField => ({ type: "i8" }),
    u16: (): RoomField => ({ type: "u16" }),
    i16: (scale?: number): RoomField => ({ type: "i16", ...(scale === undefined ? {} : { scale }) }),
    u32: (): RoomField => ({ type: "u32" }),
    bool: (): RoomField => ({ type: "bool" }),
    /** Metres sent as int16 centimetres: +-327 m at 1 cm. */
    cm: (): RoomField => ({ type: "i16", scale: 100 }),
    /** Radians as int16 (+-pi at 0.0001 rad). */
    angle: (): RoomField => ({ type: "i16", scale: 32767 / Math.PI }),
    /** Radians as int8 (+-pi at 0.025 rad): pitch, a turret. */
    angle8: (): RoomField => ({ type: "i8", scale: 127 / Math.PI }),
    /** UTF-8 text of at most `max` bytes (a name). Put text in `meta`, never in `player`. */
    text: (max: number): RoomField => ({ type: "text", max }),
}

/** A room's declared fields: per player every tick, per player round-robin, per event. */
export interface RoomFields {
    player: Record<string, RoomField>
    meta?: Record<string, RoomField>
    event?: Record<string, RoomField>
}

/** The schema as clients get it: ordered lists, so every platform decodes the same order. */
export interface RoomSchemaJson {
    player: { name: string; type: RoomFieldType; scale?: number; max?: number }[]
    meta: { name: string; type: RoomFieldType; scale?: number; max?: number }[]
    event: { name: string; type: RoomFieldType; scale?: number; max?: number }[]
}

export const ROOM_HEADER_BYTES = 8
/** Kit-owned bytes per player: slot u8 and ackSeq u16. */
export const ROOM_PLAYER_KIT_BYTES = 3
export const ROOM_FLAG_ENDING = 1
export const ROOM_FLAG_ENDED = 2
/** Too large for the room's cap: positions only (no meta, no events). */
export const ROOM_FLAG_POSITIONS_ONLY = 4

/** The relay charges each frame at least this many bytes per follower (its limits page). */
export const RELAY_MIN_FRAME_BYTES = 256
/** Room ids are at most this long, so the charged size of a frame is known when the room is declared. */
export const ROOM_ID_MAX_LENGTH = 40

const RANGES: Record<Exclude<RoomFieldType, "text" | "bool">, [number, number, number]> = {
    u8: [0, 255, 1],
    i8: [-128, 127, 1],
    u16: [0, 65535, 2],
    i16: [-32768, 32767, 2],
    u32: [0, 4294967295, 4],
}

const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,31}$/
const RESERVED_PLAYER_NAMES = new Set(["slot", "ackSeq", "userId", "input", "inputFresh", "bot"])

/** Problems with a field list (empty when it packs). */
export function roomFieldProblems(fields: RoomFields): string[] {
    const problems: string[] = []
    const groups: [string, Record<string, RoomField> | undefined][] = [
        ["player", fields.player],
        ["meta", fields.meta],
        ["event", fields.event],
    ]
    const playerNames = new Set<string>()
    for (const [group, list] of groups) {
        for (const [name, declared] of Object.entries(list ?? {})) {
            if (!FIELD_NAME.test(name))
                problems.push(`${group}.${name}: field names are camelCase letters and digits`)
            if ((group === "player" || group === "meta") && RESERVED_PLAYER_NAMES.has(name)) {
                problems.push(`${group}.${name}: "${name}" is the kit's own`)
            }
            if (group !== "event") {
                if (playerNames.has(name))
                    problems.push(`${group}.${name}: player and meta share one namespace`)
                playerNames.add(name)
            }
            if (declared.type === "text") {
                if (group === "player")
                    problems.push(`player.${name}: text goes in meta (sent round-robin), not in player`)
                if (!Number.isInteger(declared.max) || declared.max! < 1 || declared.max! > 64) {
                    problems.push(`${group}.${name}: text needs max 1..64 bytes`)
                }
            } else if (!(declared.type in RANGES) && declared.type !== "bool") {
                problems.push(`${group}.${name}: unknown type ${String(declared.type)}`)
            }
            if (declared.scale !== undefined && !(Number.isFinite(declared.scale) && declared.scale > 0)) {
                problems.push(`${group}.${name}: scale must be a positive number`)
            }
        }
    }
    if (Object.keys(fields.player ?? {}).length === 0) problems.push("player: declare at least one field")
    return problems
}

export function roomSchemaJson(fields: RoomFields): RoomSchemaJson {
    const list = (group: Record<string, RoomField> | undefined) =>
        Object.entries(group ?? {}).map(([name, declared]) => ({
            name,
            type: declared.type,
            ...(declared.scale === undefined ? {} : { scale: declared.scale }),
            ...(declared.max === undefined ? {} : { max: declared.max }),
        }))
    return { player: list(fields.player), meta: list(fields.meta), event: list(fields.event) }
}

function fieldBytes(declared: RoomField): number {
    if (declared.type === "bool") return 1
    if (declared.type === "text") return 1 + (declared.max ?? 0)
    return RANGES[declared.type][2]
}

function groupBytes(group: Record<string, RoomField> | undefined): number {
    return Object.values(group ?? {}).reduce((sum, declared) => sum + fieldBytes(declared), 0)
}

/** The largest packed frame (raw bytes) a room can send: every player, the meta allowance, every event. */
export function worstCaseFrameBytes(
    fields: RoomFields,
    maxPlayers: number,
    maxEvents: number,
    metaPerTick: number,
): number {
    const meta = Object.keys(fields.meta ?? {}).length === 0 ? 0 : metaPerTick * (1 + groupBytes(fields.meta))
    return (
        ROOM_HEADER_BYTES +
        maxPlayers * (ROOM_PLAYER_KIT_BYTES + groupBytes(fields.player)) +
        1 +
        meta +
        1 +
        maxEvents * groupBytes(fields.event)
    )
}

/** The relay topic a room publishes on. */
export function roomTopic(name: string, id: string): string {
    return `room:${name}:${id}`
}

/**
 * What the relay charges for one frame per follower: the whole SSE frame
 * it writes (`event: message`, the topic and the base64 data in its JSON
 * envelope), and never less than RELAY_MIN_FRAME_BYTES.
 */
export function chargedFrameBytes(topic: string, base64Length: number): number {
    const frame = `event: message\ndata: {"topic":${JSON.stringify(topic)},"data":""}\n\n`
    return Math.max(RELAY_MIN_FRAME_BYTES, Buffer.byteLength(frame, "utf8") + base64Length)
}

/** The charged size of the largest frame of a room named `name` (ids of ROOM_ID_MAX_LENGTH). */
export function worstCaseChargedBytes(name: string, rawBytes: number): number {
    return chargedFrameBytes(roomTopic(name, "x".repeat(ROOM_ID_MAX_LENGTH)), 4 * Math.ceil(rawBytes / 3))
}

/** The relay budgets rooms share (https://spaceboy.ai/docs/agents/limits.md#live-updates). */
export interface RoomBudget {
    tier: "FREE" | "PUBLISHED"
    /** Publishes per second per topic. */
    topicPublishesPerSecond: number
    /** Publishes per second across the environment: rooms use all of it (table signals then get resyncs). */
    publishesPerSecond: number
    /** Fan-out bytes per second across the environment (charged frame x followers). */
    fanoutBytesPerSecond: number
    /** Streams (followers) the environment holds at once. */
    streams: number
}

/** Free development, the tier every environment starts on and the one boot checks hold rooms to. */
export const FREE_ROOM_BUDGET: RoomBudget = {
    tier: "FREE",
    topicPublishesPerSecond: 10,
    publishesPerSecond: 40,
    fanoutBytesPerSecond: 64 * 1024,
    streams: 20,
}

export const PUBLISHED_ROOM_BUDGET: RoomBudget = {
    tier: "PUBLISHED",
    topicPublishesPerSecond: 60,
    publishesPerSecond: 60,
    fanoutBytesPerSecond: 1024 * 1024,
    streams: 300,
}

/**
 * Rooms at once = floor(min(P / H, B / (max(S, 256) x F x H), N / F)), with
 * S the charged frame size, F the followers, H the tick rate and N the
 * environment's streams (free development: 20, so three rooms of 6).
 */
export function roomsAtOnce(
    budget: RoomBudget,
    room: { hz: number; chargedBytes: number; followers: number },
): number {
    if (room.hz > budget.topicPublishesPerSecond) return 0
    const byPublishes = budget.publishesPerSecond / room.hz
    const byBytes =
        budget.fanoutBytesPerSecond /
        (Math.max(room.chargedBytes, RELAY_MIN_FRAME_BYTES) * room.followers * room.hz)
    const byStreams = budget.streams / room.followers
    return Math.floor(Math.min(byPublishes, byBytes, byStreams))
}

// ---- packing ---------------------------------------------------------------

export interface FramePlayer {
    slot: number
    ackSeq: number
    values: Record<string, unknown>
}

export interface FrameInput {
    flags: number
    tick: number
    tenthsLeft: number
    generation: number
    players: FramePlayer[]
    meta: { slot: number; values: Record<string, unknown> }[]
    events: Record<string, unknown>[]
}

class Writer {
    private buffer = Buffer.alloc(256)
    length = 0

    private room(bytes: number): void {
        if (this.length + bytes <= this.buffer.length) return
        const next = Buffer.alloc(Math.max(this.buffer.length * 2, this.length + bytes))
        this.buffer.copy(next, 0, 0, this.length)
        this.buffer = next
    }

    u8(value: number): void {
        this.room(1)
        this.buffer.writeUInt8(value, this.length)
        this.length += 1
    }

    u16(value: number): void {
        this.room(2)
        this.buffer.writeUInt16BE(value, this.length)
        this.length += 2
    }

    u24(value: number): void {
        this.u8((value >>> 16) & 0xff)
        this.u16(value & 0xffff)
    }

    bytes(value: Buffer): void {
        this.room(value.length)
        value.copy(this.buffer, this.length)
        this.length += value.length
    }

    field(declared: RoomField, raw: unknown): void {
        if (declared.type === "bool") {
            this.u8(raw === true ? 1 : 0)
            return
        }
        if (declared.type === "text") {
            const text = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw)
            const bytes = utf8Prefix(text, declared.max ?? 0)
            this.u8(bytes.length)
            this.bytes(bytes)
            return
        }
        const [min, max, size] = RANGES[declared.type]
        const number = typeof raw === "number" && Number.isFinite(raw) ? raw : 0
        const value = Math.min(max, Math.max(min, Math.round(number * (declared.scale ?? 1))))
        this.room(size)
        if (declared.type === "u8") this.buffer.writeUInt8(value, this.length)
        else if (declared.type === "i8") this.buffer.writeInt8(value, this.length)
        else if (declared.type === "u16") this.buffer.writeUInt16BE(value, this.length)
        else if (declared.type === "i16") this.buffer.writeInt16BE(value, this.length)
        else this.buffer.writeUInt32BE(value, this.length)
        this.length += size
    }

    done(): Buffer {
        return this.buffer.subarray(0, this.length)
    }
}

/** The longest prefix of `text` within `max` UTF-8 bytes, never splitting a character. */
function utf8Prefix(text: string, max: number): Buffer {
    const bytes = Buffer.from(text, "utf8")
    if (bytes.length <= max) return bytes
    let end = max
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
    return bytes.subarray(0, end)
}

/** Packs one frame (raw bytes; base64 it for the relay). */
export function packFrame(fields: RoomFields, frame: FrameInput): Buffer {
    const writer = new Writer()
    writer.u8(frame.flags & 0xff)
    writer.u24(frame.tick & 0xffffff)
    writer.u16(Math.min(65535, Math.max(0, Math.round(frame.tenthsLeft))))
    writer.u8(frame.generation & 0xff)
    writer.u8(frame.players.length)
    const player = Object.entries(fields.player)
    for (const entry of frame.players) {
        writer.u8(entry.slot)
        writer.u16(entry.ackSeq & 0xffff)
        for (const [name, declared] of player) writer.field(declared, entry.values[name])
    }
    const meta = Object.entries(fields.meta ?? {})
    const metaEntries = meta.length === 0 ? [] : frame.meta
    writer.u8(metaEntries.length)
    for (const entry of metaEntries) {
        writer.u8(entry.slot)
        for (const [name, declared] of meta) writer.field(declared, entry.values[name])
    }
    const event = Object.entries(fields.event ?? {})
    const events = event.length === 0 ? [] : frame.events
    writer.u8(events.length)
    for (const entry of events) {
        for (const [name, declared] of event) writer.field(declared, entry[name])
    }
    return writer.done()
}

export interface DecodedFrame {
    flags: number
    tick: number
    secondsLeft: number
    generation: number
    players: Record<string, unknown>[]
    meta: Record<string, unknown>[]
    events: Record<string, unknown>[]
}

/** Decodes a frame with its schema: the reference decoder the client tests and the size test use. */
export function unpackFrame(schema: RoomSchemaJson, bytes: Buffer): DecodedFrame {
    let at = 0
    const u8 = () => bytes.readUInt8(at++)
    const u16 = () => {
        const value = bytes.readUInt16BE(at)
        at += 2
        return value
    }
    const read = (declared: RoomSchemaJson["player"][number]): unknown => {
        const scale = declared.scale ?? 1
        switch (declared.type) {
            case "bool":
                return u8() === 1
            case "text": {
                const length = u8()
                const text = bytes.subarray(at, at + length).toString("utf8")
                at += length
                return text
            }
            case "u8":
                return u8() / scale
            case "i8":
                return bytes.readInt8(at++) / scale
            case "u16":
                return u16() / scale
            case "i16": {
                const value = bytes.readInt16BE(at)
                at += 2
                return value / scale
            }
            case "u32": {
                const value = bytes.readUInt32BE(at)
                at += 4
                return value / scale
            }
        }
    }
    const flags = u8()
    const tick = (u8() << 16) | u16()
    const secondsLeft = u16() / 10
    const generation = u8()
    const players: Record<string, unknown>[] = []
    for (let count = u8(); count > 0; count--) {
        const entry: Record<string, unknown> = { slot: u8(), ackSeq: u16() }
        for (const declared of schema.player) entry[declared.name] = read(declared)
        players.push(entry)
    }
    const meta: Record<string, unknown>[] = []
    for (let count = u8(); count > 0; count--) {
        const entry: Record<string, unknown> = { slot: u8() }
        for (const declared of schema.meta) entry[declared.name] = read(declared)
        meta.push(entry)
    }
    const events: Record<string, unknown>[] = []
    for (let count = u8(); count > 0; count--) {
        const entry: Record<string, unknown> = {}
        for (const declared of schema.event) entry[declared.name] = read(declared)
        events.push(entry)
    }
    return { flags, tick, secondsLeft, generation, players, meta, events }
}
