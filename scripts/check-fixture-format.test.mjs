import assert from "node:assert/strict"
import test from "node:test"
import { byteComparedFixtures } from "./check-fixture-format.mjs"

test("a JSON name committed in two test directories is byte-compared; a unique one is not", () => {
    const files = [
        "web/app/tests/Live/room-frames.json",
        "ios/AppTests/room-frames.json",
        "web/app/tests/Live/only-here.json",
        "web/app/src/room-frames.json",
        "package.json",
    ]
    assert.deepEqual(byteComparedFixtures(files), [
        "web/app/tests/Live/room-frames.json",
        "ios/AppTests/room-frames.json",
    ])
})

test("*.golden.json is always byte-compared", () => {
    assert.deepEqual(byteComparedFixtures(["firebase/functions/test/x.golden.json"]), [
        "firebase/functions/test/x.golden.json",
    ])
})
