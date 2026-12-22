package com.baseapp.android

import com.baseapp.android.api.ApiException
import com.baseapp.android.api.HttpStream
import com.baseapp.android.live.LiveFollowRequest
import com.baseapp.android.live.LiveMode
import com.baseapp.android.live.LiveQueries
import com.baseapp.android.live.LiveQueryTicket
import com.baseapp.android.live.LiveRoomSnapshot
import com.baseapp.android.live.LiveRoomStatus
import com.baseapp.android.live.LiveTicketAnswer
import com.baseapp.android.live.RoomFrames
import com.baseapp.android.live.RoomSchema
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `live.room` (docs/live.md "Rooms") on virtual time: the golden frames the
 * server encoded, one ticket shared with live.query, zero GETs while live,
 * inputs coalesced to 2 x hz, acks, the 2 s gap, polling only while
 * refused, and the end of a match.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LiveRoomTest {
    @Serializable
    data class Move(val dx: Int)

    private val fixture: JsonObject = Json.parseToJsonElement(
        javaClass.classLoader!!.getResource("room-frames.json")!!.readText(),
    ).jsonObject
    private val schemaJson = fixture["schema"]!!
    private val schema = Json.decodeFromJsonElement(RoomSchema.serializer(), schemaJson)
    private fun frame(index: Int) = fixture["frames"]!!.jsonArray[index].jsonObject["base64"]!!.jsonPrimitive.content

    private class Harness(val test: TestScope, var ticketAnswer: LiveTicketAnswer?, val hello: () -> JsonElement, val helloStatus: Int? = null) {
        val gets = mutableListOf<String>()
        val posts = mutableListOf<Pair<String, JsonElement>>()
        val tickets = mutableListOf<List<LiveFollowRequest>>()
        val lines = Channel<String?>(Channel.UNLIMITED)
        val client = LiveQueries(
            get = { path ->
                gets.add(path)
                hello()
            },
            ticket = { follows ->
                tickets.add(follows)
                ticketAnswer ?: LiveTicketAnswer(ticket = null)
            },
            post = { path, body ->
                posts.add(path to body)
                if (path.endsWith("/hello")) {
                    helloStatus?.let { throw ApiException.Auth(it) }
                    hello()
                } else {
                    null
                }
            },
            openStream = { HttpStream(200, null, read = { lines.receive() }) },
            scope = test.backgroundScope,
            random = { 0.5 },
            nowMs = { test.testScheduler.currentTime },
            log = { },
        )

        fun send(event: String, data: String) {
            lines.trySend("event: $event")
            lines.trySend("data: $data")
            lines.trySend("")
        }

        fun frame(base64: String) = send("message", """{"topic":"room:arena:m1","data":"$base64"}""")
    }

    private val liveTicket = LiveTicketAnswer(ticket = LiveQueryTicket("https://relay.example/stream?t=x", "2026-12-21T00:00:00Z"))

    private fun helloAnswer(you: Int? = null, frame: String? = null): JsonElement = JsonObject(
        mapOf(
            "status" to JsonPrimitive("live"),
            "hz" to JsonPrimitive(10),
            "schema" to schemaJson,
            "secondsLeft" to JsonPrimitive(60),
        ) + (you?.let { mapOf("you" to JsonPrimitive(it)) } ?: emptyMap()) + (frame?.let { mapOf("frame" to JsonPrimitive(it)) } ?: emptyMap()),
    )

    private fun TestScope.collect(h: Harness, into: MutableList<Any> = mutableListOf()): MutableList<Any> {
        backgroundScope.launch {
            try {
                h.client.room("arena", "m1").snapshots.collect { into.add(it) }
            } catch (error: Throwable) {
                into.add(error)
            }
        }
        return into
    }

    @Test
    fun decodesTheGoldenFramesTheServerEncoded() {
        for (entry in fixture["frames"]!!.jsonArray) {
            val expected = entry.jsonObject["decoded"]!!.jsonObject
            val decoded = RoomFrames.decodeBase64(schema, entry.jsonObject["base64"]!!.jsonPrimitive.content)
            assertEquals(expected["tick"]!!.jsonPrimitive.int, decoded.tick)
            assertEquals(expected["flags"]!!.jsonPrimitive.int, decoded.flags)
            val players = expected["players"] as JsonArray
            assertEquals(players.size, decoded.players.size)
            players.forEachIndexed { index, player ->
                for ((name, value) in player.jsonObject) {
                    val actual = decoded.players[index][name]
                    assertEquals(name, value.jsonPrimitive.content.toDouble(), (actual as Number).toDouble(), 1e-9)
                }
            }
            for ((index, meta) in (expected["meta"] as JsonArray).withIndex()) {
                assertEquals(meta.jsonObject["name"]!!.jsonPrimitive.content, decoded.meta[index]["name"])
            }
            assertEquals((expected["events"] as JsonArray).size, decoded.events.size)
        }
    }

    @Test
    fun sharesTheTicketDecodesEveryFrameAndNeverGetsWhileLive() = runTest {
        val h = Harness(this, liveTicket, { helloAnswer() })
        val seen = collect(h)
        backgroundScope.launch { h.client.queryJson("/api/rides/r1", on = "rides", ids = listOf("r1")).collect { } }
        runCurrent()
        assertEquals(LiveFollowRequest(room = "arena", id = "m1"), h.tickets.last()[0])
        assertEquals("/api/_rooms/arena/m1/hello", h.posts.first().first)
        h.send("ready", "{}")
        runCurrent()
        h.gets.clear()
        repeat(50) {
            h.frame(frame(0))
            advanceTimeBy(100)
            runCurrent()
        }
        assertEquals(emptyList<String>(), h.gets.filter { it.startsWith("/api/_rooms") })
        val stats = h.client.stats()
        assertEquals(LiveMode.LIVE, stats.mode)
        assertEquals(50, stats.frames)
        assertEquals(0, stats.polls)
        // The same tick twice is shown once; meta is merged per slot.
        assertEquals(1, seen.size)
        val snapshot = seen[0] as LiveRoomSnapshot
        assertEquals("Zoë the", snapshot.players[1].text("name"))
        assertEquals(65535, snapshot.players[1].ackSeq)
        h.client.close()
    }

    @Test
    fun sendsOnlyTheLatestInputAtMostTwiceHzAndListsTheUnacked() = runTest {
        val h = Harness(this, liveTicket, { helloAnswer(you = 0) })
        val seen = collect(h)
        runCurrent()
        h.send("ready", "{}")
        runCurrent()
        val room = h.client.room("arena", "m1")
        repeat(100) { index ->
            room.send(Move(index))
            advanceTimeBy(10)
            runCurrent()
        }
        val inputs = h.posts.filter { it.first.endsWith("/input") }
        assertTrue("${inputs.size} inputs", inputs.size in 19..21)
        assertTrue(inputs.last().second.jsonObject["input"]!!.jsonObject["dx"]!!.jsonPrimitive.int > 90)
        h.frame(frame(0)) // acks seq 7 for slot 0
        runCurrent()
        val snapshot = seen.last() as LiveRoomSnapshot
        assertEquals(0, snapshot.you?.slot)
        assertTrue(snapshot.unacked.all { it.first > 7 })
        assertEquals(inputs.size - 7, snapshot.unacked.size)
        h.client.close()
    }

    @Test
    fun inputsCarryASessionPerFollowSoAReSubscribeCountsFromOneAgain() = runTest {
        val h = Harness(this, liveTicket, { helloAnswer() })
        val first = backgroundScope.launch { h.client.room("arena", "m1").snapshots.collect { } }
        runCurrent()
        val room = h.client.room("arena", "m1")
        room.send(Move(1))
        advanceTimeBy(100)
        runCurrent()
        room.send(Move(2))
        advanceTimeBy(100)
        runCurrent()
        first.cancel()
        runCurrent()
        backgroundScope.launch { h.client.room("arena", "m1").snapshots.collect { } }
        runCurrent()
        room.send(Move(3))
        advanceTimeBy(100)
        runCurrent()
        val inputs = h.posts.filter { it.first.endsWith("/input") }.map { it.second.jsonObject }
        assertEquals(listOf(1, 2, 1), inputs.map { it["seq"]!!.jsonPrimitive.int })
        val sessions = inputs.map { it["session"]!!.jsonPrimitive.content }
        assertTrue(sessions[0].matches(Regex("^[a-f0-9]{16}$")))
        assertEquals(sessions[0], sessions[1])
        assertTrue(sessions[2] != sessions[0])
        h.client.close()
    }

    @Test
    fun saysHelloAgainAfterTwoSecondsWithoutAFrame() = runTest {
        val h = Harness(this, liveTicket, { helloAnswer() })
        collect(h)
        runCurrent()
        h.send("ready", "{}")
        runCurrent()
        h.frame(frame(0))
        runCurrent()
        advanceTimeBy(1_900)
        runCurrent()
        assertEquals(1, h.posts.count { it.first.endsWith("/hello") })
        advanceTimeBy(200)
        runCurrent()
        assertEquals(2, h.posts.count { it.first.endsWith("/hello") })
        assertEquals(0, h.gets.size)
        h.client.close()
    }

    @Test
    fun pollsFramesOnlyWhileTheStreamIsRefused() = runTest {
        val h = Harness(this, null, { helloAnswer(frame = frame(1)) })
        collect(h)
        runCurrent()
        assertEquals(LiveMode.POLLING, h.client.stats().mode)
        // Not while a stream may still open: the first poll 2 s in, then at hz.
        advanceTimeBy(1_900)
        runCurrent()
        assertEquals(0, h.gets.size)
        advanceTimeBy(1_100)
        runCurrent()
        assertTrue("${h.gets.size} polls", h.gets.size >= 8)
        assertTrue(h.gets.all { it == "/api/_rooms/arena/m1" })
        assertEquals(h.gets.size, h.client.stats().polls)
        h.client.close()
    }

    @Test
    fun stopsAtTheEndOfTheMatchAndHandsARefusalToTheCollector() = runTest {
        val h = Harness(this, liveTicket, { helloAnswer() })
        val seen = collect(h)
        runCurrent()
        h.send("ready", "{}")
        runCurrent()
        h.frame(frame(1))
        runCurrent()
        assertEquals(LiveRoomStatus.ENDING, (seen.last() as LiveRoomSnapshot).status)
        h.frame(frame(2))
        runCurrent()
        val last = seen.last() as LiveRoomSnapshot
        assertEquals(LiveRoomStatus.ENDED, last.status)
        assertTrue(last.positionsOnly)
        val posts = h.posts.size
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(posts, h.posts.size)
        h.client.close()

        val refused = Harness(this, liveTicket, { helloAnswer() }, helloStatus = 403)
        val errors = collect(refused)
        runCurrent()
        assertTrue(errors.single() is ApiException)
        assertEquals(LiveMode.IDLE, refused.client.stats().mode)
        refused.client.close()
    }
}
