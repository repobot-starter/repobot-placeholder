package com.baseapp.android

import com.baseapp.android.api.ApiException
import com.baseapp.android.api.HttpStream
import com.baseapp.android.live.LiveFollowRequest
import com.baseapp.android.live.LiveMode
import com.baseapp.android.live.LiveQueries
import com.baseapp.android.live.LiveQueryTicket
import com.baseapp.android.live.LiveRefusal
import com.baseapp.android.live.LiveTicketAnswer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** `live.query` (live/LiveQuery.kt) against a fake GET, ticket and stream on virtual time. */
@OptIn(ExperimentalCoroutinesApi::class)
class LiveQueryTest {
    @Serializable
    data class Ride(val id: String, val status: String = "requested")

    /** The fakes behind one [LiveQueries]: GETs answer from [bodies] unless [gates] holds them. */
    private class Harness(val test: TestScope, var ticketAnswer: LiveTicketAnswer?) {
        val gets = mutableListOf<String>()
        val tickets = mutableListOf<List<LiveFollowRequest>>()
        val bodies = mutableMapOf<String, String>()
        val failures = mutableMapOf<String, Exception>()
        val gates = mutableMapOf<String, CompletableDeferred<Unit>>()
        val lines = Channel<String?>(Channel.UNLIMITED)
        val logs = mutableListOf<String>()
        val client = LiveQueries(
            get = { path ->
                gets.add(path)
                gates[path]?.await()
                failures[path]?.let { throw it }
                Json.parseToJsonElement(bodies[path] ?: "null")
            },
            ticket = { follows ->
                tickets.add(follows)
                ticketAnswer ?: LiveTicketAnswer(ticket = null)
            },
            openStream = { HttpStream(200, null, read = { lines.receive() }) },
            scope = test.backgroundScope,
            random = { 0.5 },
            nowMs = { test.testScheduler.currentTime },
            log = { logs.add(it) },
        )

        fun send(event: String, data: String) {
            lines.trySend("event: $event")
            lines.trySend("data: $data")
            lines.trySend("")
        }

        fun getsOf(path: String) = gets.count { it == path }
    }

    private val liveTicket = LiveTicketAnswer(ticket = LiveQueryTicket("https://relay.example/stream?t=x", "2026-12-20T00:00:00Z"))

    private fun TestScope.harness(answer: LiveTicketAnswer? = liveTicket) = Harness(this, answer)

    private fun TestScope.collect(flow: kotlinx.coroutines.flow.Flow<*>, into: MutableList<Any?> = mutableListOf()): Pair<Job, MutableList<Any?>> {
        val job = backgroundScope.launch {
            try {
                flow.collect { into.add(it) }
            } catch (error: Throwable) {
                into.add(error)
            }
        }
        return job to into
    }

    @Suppress("UNUSED_PARAMETER")
    private fun TestScope.settle(h: Harness) {
        runCurrent()
    }

    @Test
    fun ticketAsksByRowsOrByTable() = runTest {
        val h = harness()
        h.bodies["/api/rides/r1"] = """{"id":"r1"}"""
        collect(h.client.query<Ride>("/api/rides/r1", on = "rides", ids = listOf("r1")))
        collect(h.client.query<List<Ride>>("/api/rides?status=requested", on = "rides"))
        settle(h)
        val follows = h.tickets.last()
        assertEquals(LiveFollowRequest("/api/rides/r1", "rides", listOf("r1")), follows[0])
        assertEquals(LiveFollowRequest("/api/rides?status=requested", "rides", null), follows[1])
        assertEquals("/api/_live/ticket", LiveQueries.ticketPath(follows))
        assertEquals(
            """{"follows":[{"path":"/api/rides/r1","on":"rides","ids":["r1"]},{"path":"/api/rides?status=requested","on":"rides"}]}""",
            com.baseapp.android.api.ApiJson.encodeToString(
                com.baseapp.android.live.LiveTicketRequest.serializer(),
                com.baseapp.android.live.LiveTicketRequest(follows),
            ),
        )
        h.client.close()
    }

    @Test
    fun overTwentyRowTopicsEveryFollowAsksByTable() = runTest {
        val h = harness()
        collect(h.client.queryJson("/api/rides/batch", on = "rides", ids = (1..20).map { "r$it" }))
        collect(h.client.queryJson("/api/rides/r1", on = "rides", ids = listOf("r1")))
        settle(h)
        // 20 row topics + rides:b = 21 > 20.
        assertTrue(h.tickets.last().all { it.ids == null })
        h.client.close()
    }

    @Test
    fun nineteenRowsAndAListCountEveryTopicAndAskByTable() = runTest {
        val h = harness()
        for (n in 1..19) collect(h.client.queryJson("/api/rides/r$n", on = "rides", ids = listOf("r$n")))
        collect(h.client.queryJson("/api/rides", on = "rides"))
        settle(h)
        // 19 row topics + rides:b + rides:t = 21 > 20.
        assertTrue(h.tickets.last().all { it.ids == null })
        h.client.close()
    }

    @Test
    fun rowsFollowedByTableRefetchAtMostOnceASecondEachUnderAFloodOfWrites() = runTest {
        val h = harness()
        for (n in 1..25) {
            h.bodies["/api/rides/r$n"] = """{"id":"r$n"}"""
            collect(h.client.queryJson("/api/rides/r$n", on = "rides", ids = listOf("r$n")))
        }
        settle(h)
        assertTrue(h.tickets.last().all { it.ids == null })
        h.send("ready", "{}")
        settle(h)
        advanceTimeBy(2_000)
        settle(h)
        val before = h.gets.size
        // 100 table writes a second for 3 seconds.
        repeat(30) {
            repeat(10) { h.send("changed", """{"topic":"rides:t"}""") }
            settle(h)
            advanceTimeBy(100)
        }
        advanceTimeBy(1_000)
        settle(h)
        val gets = h.gets.size - before
        assertTrue("$gets GETs", gets <= 25 * 4)
        assertTrue("$gets GETs", gets >= 25)
        h.client.close()
    }

    @Test
    fun aNullTicketIsAskedAgainWithBackoff() = runTest {
        val h = harness(answer = null)
        collect(h.client.queryJson("/api/rides/r1", on = "rides", ids = listOf("r1")))
        settle(h)
        assertEquals(1, h.tickets.size)
        h.ticketAnswer = liveTicket
        advanceTimeBy(2_000)
        settle(h)
        assertTrue(h.tickets.size >= 2)
        h.send("ready", "{}")
        settle(h)
        assertEquals(LiveMode.LIVE, h.client.stats().mode)
        h.client.close()
    }

    @Test
    fun aChangeRefetchesOnlyTheMatchingRowFollow() = runTest {
        val h = harness()
        h.bodies["/api/rides/r1"] = """{"id":"r1"}"""
        h.bodies["/api/rides/r2"] = """{"id":"r2"}"""
        val (_, rides1) = collect(h.client.query<Ride>("/api/rides/r1", on = "rides", ids = listOf("r1")))
        collect(h.client.query<Ride>("/api/rides/r2", on = "rides", ids = listOf("r2")))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        assertEquals(LiveMode.LIVE, h.client.stats().mode)
        val before2 = h.getsOf("/api/rides/r2")
        val before1 = h.getsOf("/api/rides/r1")
        h.bodies["/api/rides/r1"] = """{"id":"r1","status":"accepted"}"""
        h.send("changed", """{"topic":"rides:r:r1"}""")
        settle(h)
        assertEquals(before1 + 1, h.getsOf("/api/rides/r1"))
        assertEquals(before2, h.getsOf("/api/rides/r2"))
        assertEquals(Ride("r1", "accepted"), rides1.last())
        assertEquals(1, h.client.stats().signals)
        h.client.close()
    }

    @Test
    fun signalsDuringAGetCollapseIntoOneMore() = runTest {
        val h = harness()
        h.bodies["/api/rides/r1"] = """{"id":"r1"}"""
        collect(h.client.queryJson("/api/rides/r1", on = "rides", ids = listOf("r1")))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        val gate = CompletableDeferred<Unit>()
        h.gates["/api/rides/r1"] = gate
        val before = h.getsOf("/api/rides/r1")
        repeat(5) { h.send("changed", """{"topic":"rides:r:r1"}""") }
        settle(h)
        assertEquals(before + 1, h.getsOf("/api/rides/r1"))
        h.gates.remove("/api/rides/r1")
        gate.complete(Unit)
        settle(h)
        assertEquals(before + 2, h.getsOf("/api/rides/r1"))
        h.client.close()
    }

    @Test
    fun listsRefetchAtMostOnceASecondWithJitter() = runTest {
        val h = harness()
        val path = "/api/rides?status=requested"
        h.bodies[path] = "[]"
        collect(h.client.query<List<Ride>>(path, on = "rides"))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        val before = h.getsOf(path)
        h.send("changed", """{"topic":"rides:t"}""")
        h.send("changed", """{"topic":"rides:t"}""")
        settle(h)
        assertEquals(before, h.getsOf(path))
        // 1 s since the last GET, plus 250 ms jitter (random 0.5 * 500).
        advanceTimeBy(1_249)
        settle(h)
        assertEquals(before, h.getsOf(path))
        advanceTimeBy(2)
        settle(h)
        assertEquals(before + 1, h.getsOf(path))
        h.client.close()
    }

    @Test
    fun pollsEveryFiveSecondsWhileTheTicketIsNull() = runTest {
        val h = harness(answer = null)
        val path = "/api/rides/r1"
        h.bodies[path] = """{"id":"r1"}"""
        val (_, values) = collect(h.client.query<Ride>(path, on = "rides", ids = listOf("r1")))
        settle(h)
        assertEquals(1, h.getsOf(path))
        assertEquals(LiveMode.POLLING, h.client.stats().mode)
        assertEquals(listOf<Any?>(Ride("r1")), values)
        advanceTimeBy(5_001)
        settle(h)
        assertEquals(2, h.getsOf(path))
        advanceTimeBy(5_000)
        settle(h)
        assertEquals(3, h.getsOf(path))
        val stats = h.client.stats()
        assertEquals(2, stats.polls)
        assertEquals(1, stats.refetches)
        assertEquals(0, stats.signals)
        h.client.close()
    }

    @Test
    fun aResyncRefetchesTheFollowsOnItsTopic() = runTest {
        val h = harness()
        val path = "/api/rides/r1"
        h.bodies[path] = """{"id":"r1"}"""
        collect(h.client.queryJson(path, on = "rides", ids = listOf("r1")))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        val before = h.getsOf(path)
        h.send("resync", """{"topic":"rides:b"}""")
        settle(h)
        assertEquals(before + 1, h.getsOf(path))
        assertEquals(1, h.client.stats().signals)
        h.client.close()
    }

    @Test
    fun aForbiddenRefetchDropsTheFollowAndEndsItsFlow() = runTest {
        val h = harness()
        val path = "/api/rides/r1"
        h.bodies[path] = """{"id":"r1"}"""
        val (job, values) = collect(h.client.query<Ride>(path, on = "rides", ids = listOf("r1")))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        h.failures[path] = ApiException.Auth(403)
        h.send("changed", """{"topic":"rides:r:r1"}""")
        settle(h)
        val error = values.last()
        assertTrue("$error", error is ApiException.Auth && error.status == 403)
        assertTrue(job.isCompleted)
        assertEquals(LiveMode.IDLE, h.client.stats().mode)
        // Dropped: no more polls or refetches.
        val gets = h.gets.size
        advanceTimeBy(20_000)
        settle(h)
        assertEquals(gets, h.gets.size)
    }

    @Test
    fun otherFailuresAreLoggedAndPollingContinues() = runTest {
        val h = harness(answer = null)
        val path = "/api/rides/r1"
        h.failures[path] = ApiException.Server(503, safeToRetry = true)
        val (job, values) = collect(h.client.queryJson(path, on = "rides", ids = listOf("r1")))
        settle(h)
        advanceTimeBy(5_001)
        settle(h)
        assertEquals(2, h.getsOf(path))
        assertTrue(values.isEmpty())
        assertTrue(!job.isCompleted)
        assertTrue(h.logs.any { it.contains("GET /api/rides/r1 failed (503)") })
        h.client.close()
    }

    @Test
    fun refusedFollowsAreRefetchedAndPolled() = runTest {
        val h = harness(
            answer = LiveTicketAnswer(ticket = liveTicket.ticket, refused = listOf(LiveRefusal(index = 0, status = 404))),
        )
        val path = "/api/rides/r9"
        h.failures[path] = ApiException.Validation(404, "not found")
        val (job, values) = collect(h.client.queryJson(path, on = "rides", ids = listOf("r9")))
        settle(h)
        assertTrue(job.isCompleted)
        assertTrue(values.last() is ApiException.Validation)
    }

    @Test
    fun collectorsShareOneFollowAndTheLastOneLeavingRemovesIt() = runTest {
        val h = harness(answer = null)
        val path = "/api/rides/r1"
        h.bodies[path] = """{"id":"r1"}"""
        val (first, _) = collect(h.client.query<Ride>(path, on = "rides", ids = listOf("r1")))
        settle(h)
        val (second, values) = collect(h.client.query<Ride>(path, on = "rides", ids = listOf("r1")))
        settle(h)
        assertEquals(1, h.getsOf(path))
        assertEquals(listOf<Any?>(Ride("r1")), values)
        first.cancel()
        settle(h)
        assertEquals(LiveMode.POLLING, h.client.stats().mode)
        second.cancel()
        settle(h)
        assertEquals(LiveMode.IDLE, h.client.stats().mode)
        advanceTimeBy(20_000)
        settle(h)
        assertEquals(1, h.getsOf(path))
    }

    @Test
    fun theBackgroundPausesAndTheForegroundRefetches() = runTest {
        val h = harness(answer = null)
        val path = "/api/rides/r1"
        h.bodies[path] = """{"id":"r1"}"""
        collect(h.client.queryJson(path, on = "rides", ids = listOf("r1")))
        settle(h)
        h.client.setActive(false)
        advanceTimeBy(30_000)
        settle(h)
        assertEquals(1, h.getsOf(path))
        h.client.setActive(true)
        settle(h)
        assertEquals(2, h.getsOf(path))
        h.client.close()
    }

    @Test
    fun aReconnectEventAsksForANewTicketAfterTheHint() = runTest {
        val h = harness()
        collect(h.client.queryJson("/api/rides/r1", on = "rides", ids = listOf("r1")))
        settle(h)
        h.send("ready", "{}")
        settle(h)
        assertEquals(1, h.tickets.size)
        h.send("reconnect", """{"retryMs":3000}""")
        settle(h)
        assertEquals(LiveMode.POLLING, h.client.stats().mode)
        // 3 s hint + 500 ms jitter.
        advanceTimeBy(3_499)
        settle(h)
        assertEquals(1, h.tickets.size)
        advanceTimeBy(2)
        settle(h)
        assertEquals(2, h.tickets.size)
        h.client.close()
    }

    @Test(timeout = 30_000)
    fun httpTransportStreamReadsLinesAndRefusals() = kotlinx.coroutines.runBlocking {
        val server = okhttp3.mockwebserver.MockWebServer()
        server.enqueue(okhttp3.mockwebserver.MockResponse().setBody("event: ready\r\ndata: {}\n\n: hb\n"))
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(429).setHeader("Retry-After", "7"))
        server.start()
        try {
            val transport = com.baseapp.android.api.HttpTransport()
            assertEquals(0, transport.streamClient.callTimeoutMillis)
            assertEquals(60_000, transport.streamClient.readTimeoutMillis)
            val open = transport.stream(LiveQueries.streamRequest(server.url("/s").toString()))
            assertEquals(200, open.status)
            val lines = generateSequence { kotlinx.coroutines.runBlocking { open.readLine() } }.toList()
            assertEquals(listOf("event: ready", "data: {}", "", ": hb"), lines)
            open.close()
            assertEquals(null, server.takeRequest().getHeader("Origin"))
            val refused = transport.stream(LiveQueries.streamRequest(server.url("/s").toString()))
            assertEquals(429, refused.status)
            assertEquals(7.0, refused.retryAfterSeconds)
            assertEquals(null, refused.readLine())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun theDefaultStreamRequestSendsNoOrigin() {
        val request = LiveQueries.streamRequest("https://relay.example/stream?t=x")
        assertEquals(null, request.header("Origin"))
        assertEquals("text/event-stream", request.header("Accept"))
    }
}
