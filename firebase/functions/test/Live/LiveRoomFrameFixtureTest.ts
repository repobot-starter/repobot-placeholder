import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect } from "chai"
import {
    field,
    packFrame,
    roomSchemaJson,
    unpackFrame,
    ROOM_FLAG_ENDED,
    ROOM_FLAG_ENDING,
    ROOM_FLAG_POSITIONS_ONLY,
    type FrameInput,
} from "../../src/Services/Live/LiveRoomFrame.js"

/**
 * Golden room frames: the server's encoder against a committed fixture that
 * the web, Android and iOS decoders read too (their copies must be
 * identical). Regenerate after a deliberate format change:
 * WRITE_ROOM_FIXTURE=1 npm run test:file -- test/Live/LiveRoomFrameFixtureTest.ts
 */
const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, "../../../..")
const CANONICAL = path.join(here, "fixtures/room-frames.json")
const COPIES = [
    "web/app/tests/Live/room-frames.json",
    "android/app/src/test/resources/room-frames.json",
    "ios/AppTests/room-frames.json",
]

const fields = {
    player: { x: field.cm(), z: field.cm(), yaw: field.angle(), pitch: field.angle8(), flags: field.u8() },
    meta: { name: field.text(8), color: field.u8(), score: field.u16() },
    event: { kind: field.u8(), from: field.u8(), to: field.u8(), x: field.cm(), z: field.cm() },
}

const inputs: FrameInput[] = [
    {
        flags: 0,
        tick: 70_001,
        tenthsLeft: 1234,
        generation: 200,
        players: [
            { slot: 0, ackSeq: 7, values: { x: 1.25, z: -3.5, yaw: 1.5, pitch: -0.25, flags: 3 } },
            { slot: 3, ackSeq: 65535, values: { x: -327.68, z: 400, yaw: -3.14159, pitch: 0.5, flags: 0 } },
        ],
        meta: [{ slot: 3, values: { name: "Zoë the long name", color: 9, score: 1200 } }],
        events: [{ kind: 1, from: 0, to: 3, x: 1.25, z: -3.5 }],
    },
    {
        flags: ROOM_FLAG_ENDING,
        tick: 2,
        tenthsLeft: 0,
        generation: 1,
        players: [0, 1, 2, 3, 4, 5].map((slot) => ({
            slot,
            ackSeq: slot,
            values: { x: slot, z: -slot, yaw: 0, pitch: 0, flags: slot },
        })),
        meta: [],
        events: [],
    },
    {
        flags: ROOM_FLAG_ENDED | ROOM_FLAG_POSITIONS_ONLY,
        tick: 3,
        tenthsLeft: 0,
        generation: 1,
        players: [],
        meta: [],
        events: [],
    },
]

describe("Live room frames: the golden fixture every client decodes", function () {
    it("encodes the fixture's frames byte for byte, and every platform's copy is identical", function () {
        const schema = roomSchemaJson(fields)
        const frames = inputs.map((input) => {
            const bytes = packFrame(fields, input)
            return { base64: bytes.toString("base64"), decoded: unpackFrame(schema, bytes) }
        })
        const fixture = `${JSON.stringify({ schema, frames }, null, 2)}\n`
        if (process.env.WRITE_ROOM_FIXTURE === "1") {
            writeFileSync(CANONICAL, fixture)
            for (const copy of COPIES) writeFileSync(path.join(repo, copy), fixture)
        }
        expect(readFileSync(CANONICAL, "utf8")).to.equal(fixture)
        for (const copy of COPIES) {
            expect(readFileSync(path.join(repo, copy), "utf8"), copy).to.equal(fixture)
        }
        // Clamped, scaled and cut as declared.
        expect(frames[0]!.decoded.players[1]).to.deep.include({ x: -327.68, z: 327.67, ackSeq: 65535 })
        expect(frames[0]!.decoded.meta[0]).to.deep.include({ name: "Zoë the", score: 1200 })
        expect(frames[0]!.decoded.tick).to.equal(70_001)
    })
})
