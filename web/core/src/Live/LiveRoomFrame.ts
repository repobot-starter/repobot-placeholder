/**
 * Decodes a live room's packed frame (docs/live.md "Rooms"; the server's
 * encoder is firebase/functions/src/Services/Live/LiveRoomFrame.ts). The
 * schema comes from the room's `hello`, so this decoder is generic:
 *
 *     header   8 B   flags u8, tick u24, tenths of a second left u16, generation u8, players u8
 *     players  n x   slot u8, ackSeq u16, then the schema's `player` fields
 *     meta     1 B   count, then per entry: slot u8 and the `meta` fields
 *     events   1 B   count, then per event the `event` fields
 *
 * Integers are big-endian; a field with `scale` is divided by it; text is a
 * length byte and UTF-8.
 */

export type RoomFieldType = "u8" | "i8" | "u16" | "i16" | "u32" | "bool" | "text"

export interface RoomSchemaField {
    name: string
    type: RoomFieldType
    scale?: number
    max?: number
}

export interface RoomSchema {
    player: RoomSchemaField[]
    meta: RoomSchemaField[]
    event: RoomSchemaField[]
}

export const ROOM_FLAG_ENDING = 1
export const ROOM_FLAG_ENDED = 2
export const ROOM_FLAG_POSITIONS_ONLY = 4

export interface RoomFrame {
    flags: number
    tick: number
    secondsLeft: number
    generation: number
    players: Record<string, unknown>[]
    meta: Record<string, unknown>[]
    events: Record<string, unknown>[]
}

export function base64Bytes(text: string): Uint8Array {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
}

/** Decodes one frame; throws on a truncated frame. */
export function decodeRoomFrame(schema: RoomSchema, bytes: Uint8Array): RoomFrame {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let at = 0
    const u8 = () => view.getUint8(at++)
    const u16 = () => {
        const value = view.getUint16(at)
        at += 2
        return value
    }
    const text = new TextDecoder()
    const read = (field: RoomSchemaField): unknown => {
        const scale = field.scale ?? 1
        switch (field.type) {
            case "bool":
                return u8() === 1
            case "text": {
                const length = u8()
                const value = text.decode(bytes.subarray(at, at + length))
                at += length
                return value
            }
            case "u8":
                return u8() / scale
            case "i8":
                return view.getInt8(at++) / scale
            case "u16":
                return u16() / scale
            case "i16": {
                const value = view.getInt16(at)
                at += 2
                return value / scale
            }
            case "u32": {
                const value = view.getUint32(at)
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
        for (const field of schema.player) entry[field.name] = read(field)
        players.push(entry)
    }
    const meta: Record<string, unknown>[] = []
    for (let count = u8(); count > 0; count--) {
        const entry: Record<string, unknown> = { slot: u8() }
        for (const field of schema.meta) entry[field.name] = read(field)
        meta.push(entry)
    }
    const events: Record<string, unknown>[] = []
    for (let count = u8(); count > 0; count--) {
        const entry: Record<string, unknown> = {}
        for (const field of schema.event) entry[field.name] = read(field)
        events.push(entry)
    }
    return { flags, tick, secondsLeft, generation, players, meta, events }
}

/** Whether an input's seq is acknowledged by a frame's 16-bit ackSeq. */
export function isAcked(seq: number, ackSeq: number): boolean {
    return ((ackSeq - (seq & 0xffff)) & 0xffff) < 0x8000
}
