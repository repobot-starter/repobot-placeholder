package com.baseapp.android

import com.baseapp.android.live.LiveClient
import com.baseapp.android.live.LiveClientState
import com.baseapp.android.live.LiveConnection
import com.baseapp.android.live.LiveEvent
import com.baseapp.android.live.LiveSignedOutException
import com.baseapp.android.live.LiveSseMessage
import com.baseapp.android.live.LiveSseParser
import com.baseapp.android.live.LiveStreamTooLargeException
import com.baseapp.android.live.LiveTicketGrant
import com.baseapp.android.live.LiveTopic
import com.baseapp.android.live.LiveTopicGrant
import com.baseapp.android.live.LiveTransport
import com.baseapp.android.live.LiveUpdate
import com.baseapp.android.live.coalescePerTopic
import com.baseapp.android.live.OkHttpLiveTransport
import com.baseapp.android.live.readLiveLine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.Serializable
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections

class LiveSseParserTest {
    @Test
    fun parsesEventsDataCommentsAndRetry() {
        val parser = LiveSseParser()
        val lines = listOf(
            "retry: 2500", "event: ready", "data: {\"topics\":[\"t\"]}", "",
            ": hb", "",
            "event: message", "data: {\"a\":", "data:1}", "",
            "data: plain", "",
            "event: reconnect\r", "",
        )
        val messages = lines.mapNotNull { parser.feed(it) }
        assertEquals(
            listOf(
                LiveSseMessage("ready", "{\"topics\":[\"t\"]}"),
                LiveSseMessage("message", "{\"a\":\n1}"),
                LiveSseMessage("message", "plain"),
                LiveSseMessage("reconnect", ""),
            ),
            messages,
        )
        assertEquals(2500L, parser.retryMs)
    }

    @Test
    fun refusesOneEventsDataOverTheLimit() {
        val parser = LiveSseParser()
        val chunk = "data: " + "x".repeat(64 * 1024)
        repeat(3) { assertNull(parser.feed(chunk)) }
        assertThrows(LiveStreamTooLargeException::class.java) { parser.feed(chunk) }
    }

    @Test
    fun readsBoundedLines() {
        val source = Buffer().writeUtf8("event: ready\r\ndata: {}\n\nlast")
        assertEquals(listOf("event: ready", "data: {}", "", "last"), generateSequence { readLiveLine(source) }.toList())
        val long = Buffer().writeUtf8("data: " + "x".repeat(LiveSseParser.MAX_BYTES) + "\n")
        assertThrows(LiveStreamTooLargeException::class.java) { readLiveLine(long) }
    }

    @Test
    fun reconnectDelayHonoursTheRelayHintWithinOneToTenSeconds() {
        assertEquals(4_500L, LiveClient.reconnectDelayMs(4_000, 0.5))
        assertEquals(10_000L, LiveClient.reconnectDelayMs(60_000, 0.0))
        assertEquals(1_000L, LiveClient.reconnectDelayMs(0, 0.0))
        assertEquals(2_000L, LiveClient.reconnectDelayMs(null, 0.5))
    }

    @Test
    fun onlyHttpsOrLocalStreamUrlsAreAllowed() {
        assertTrue(LiveClient.isStreamUrlAllowed("https://relay.example/subscribe"))
        assertTrue(LiveClient.isStreamUrlAllowed("http://localhost:8080/subscribe"))
        assertTrue(LiveClient.isStreamUrlAllowed("http://127.0.0.1:8080/subscribe"))
        assertFalse(LiveClient.isStreamUrlAllowed("http://relay.example/subscribe"))
        assertFalse(LiveClient.isStreamUrlAllowed("http://localhost.evil.example/subscribe"))
        assertFalse(LiveClient.isStreamUrlAllowed("ws://relay.example/subscribe"))
        assertFalse(LiveClient.isStreamUrlAllowed("not a url"))
    }

    @Serializable
    data class Room(val x: Int)

    @Test
    fun rowsDecode() {
        assertEquals(Room(3), LiveEvent.Rows(LiveTopic("room"), "{\"x\":3}").decode<Room>())
    }
}

class OkHttpLiveTransportTest {
    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun readsLinesIncludingBlankOnesAndSendsNoOrigin() = runBlocking {
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "text/event-stream")
                .setBody("retry: 1000\nevent: ready\r\ndata: {}\n\n: hb\n"),
        )
        val connection = OkHttpLiveTransport().open(server.url("/subscribe?ticket=t1").toString())
        val lines = generateSequence { runBlocking { connection.readLine() } }.toList()
        assertEquals(200, connection.status)
        assertEquals(listOf("retry: 1000", "event: ready", "data: {}", "", ": hb"), lines)
        val request = server.takeRequest()
        assertNull(request.getHeader("Origin"))
        assertEquals("text/event-stream", request.getHeader("Accept"))
    }

    @Test
    fun reportsRefusalsWithRetryAfter() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "7").setBody("{}"))
        val connection = OkHttpLiveTransport().open(server.url("/subscribe?ticket=t1").toString())
        assertEquals(429, connection.status)
        assertEquals(7.0, connection.retryAfterSeconds)
        assertNull(connection.readLine())
    }
}

class LiveClientTest {
    private val room = LiveTopic("room", "abc")
    private val board = LiveTopic("board")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After
    fun tearDown() {
        scope.cancel()
    }

    // --- Routing ---

    @Test
    fun connectsAndRoutesEachEventToTheFollowersOfItsTopic() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val roomEvents = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        assertEquals("connected", roomEvents.next())

        // A follower with a new topic reopens the shared stream with one ticket for both.
        val boardEvents = collect(client, listOf(board))
        harness.transport.waitForOpens(2)
        waitUntil { harness.transport.isClosed(0) }
        assertEquals(setOf(room, board), harness.tickets.requests.last().toSet())
        harness.transport.push(1, ready)
        harness.transport.push(1, event("changed", "{\"topic\":\"env/board\"}"))
        harness.transport.push(1, event("message", "{\"topic\":\"env/room/abc\",\"data\":{\"x\":1}}"))
        assertEquals(listOf("reconnected", "rows:room/abc:{\"x\":1}"), listOf(roomEvents.next(), roomEvents.next()))
        assertEquals(listOf("connected", "changed:board/"), listOf(boardEvents.next(), boardEvents.next()))
    }

    @Test
    fun aNewFollowerOfTopicsAlreadyOpenIsToldItIsConnected() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val first = collect(client, listOf(room, board))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        first.next()
        val second = collect(client, listOf(board))
        assertEquals("connected", second.next())
        assertEquals(1, harness.transport.openCount)
    }

    // --- Reconnect with fresh tickets ---

    @Test
    fun reconnectFromTheRelayFetchesAFreshTicket() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        harness.transport.push(0, event("reconnect", "{}"))
        harness.transport.waitForOpens(2)
        harness.transport.push(1, ready)
        assertEquals("reconnected", events.next())
        assertEquals(2, harness.tickets.requests.size)
        assertEquals(2, harness.transport.openedUrls.toSet().size)
        // No retry hint: 1-3 s (random 0.5).
        assertEquals(listOf(2_000L), harness.sleeps.toList())
    }

    @Test
    fun reconnectWaitsTheRelaysRetryHint() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, listOf("retry: 3000") + ready)
        events.next()
        harness.transport.push(0, listOf("retry: 7000") + event("reconnect", "{\"reason\":\"new_revision\",\"retryMs\":7000}"))
        harness.transport.waitForOpens(2)
        // 7 s hint + 0.5 s jitter.
        assertEquals(listOf(7_500L), harness.sleeps.toList())
    }

    @Test
    fun aStreamOverTheDataLimitIsDroppedAndReconnects() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        val huge = "data: " + "x".repeat(64 * 1024)
        harness.transport.push(0, listOf("event: message", huge, huge, huge, huge, huge))
        harness.transport.waitForOpens(2)
    }

    @Test
    fun aTicketUrlThatIsNotHttpsLeavesTheClientInert() = runBlocking {
        val harness = Harness(ticketUrl = "http://relay.test/subscribe")
        val client = harness.client()
        collect(client, listOf(room))
        waitUntil { client.state == LiveClientState.OFF }
        assertEquals(0, harness.transport.openCount)
    }

    @Test
    fun stopOnLocalSignOutClosesTheStreamUntilTheNextFollow() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        client.stop()
        waitUntil { harness.transport.isClosed(0) }
        assertEquals(LiveClientState.SIGNED_OUT, client.state)
        assertEquals(1, harness.transport.openCount)
        // Signed in again: the next screen's follow reopens with a new ticket.
        collect(client, listOf(board))
        harness.transport.waitForOpens(2)
    }

    @Test
    fun revokedFetchesAFreshTicketToo() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        harness.transport.push(0, event("revoked", "{\"reason\":\"access_changed\"}"))
        harness.transport.waitForOpens(2)
        assertEquals(2, harness.tickets.requests.size)
    }

    @Test
    fun a401GetsANewTicketAtOnceThenBacksOff() = runBlocking {
        val harness = Harness(statuses = listOf(401, 401))
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(3)
        harness.transport.push(2, ready)
        assertEquals("connected", events.next())
        assertEquals(listOf(1_500L), harness.sleeps.toList())
        assertEquals(3, harness.tickets.requests.size)
    }

    @Test
    fun a429WaitsForRetryAfter() = runBlocking {
        val harness = Harness(statuses = listOf(429), retryAfterSeconds = 7.0)
        val client = harness.client()
        collect(client, listOf(room))
        harness.transport.waitForOpens(2)
        assertEquals(listOf(7_500L), harness.sleeps.toList())
    }

    @Test
    fun refusalsBackOffExponentiallyUpToTheCap() = runBlocking {
        val harness = Harness(statuses = List(8) { 500 }, random = 0.0, ticketLimit = 8)
        val client = harness.client()
        collect(client, listOf(room))
        waitUntil { client.state == LiveClientState.OFF }
        assertEquals(listOf(500L, 1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L), harness.sleeps.toList())
    }

    @Test
    fun aDroppedStreamReconnectsAfterAShortBackoff() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        harness.transport.finish(0)
        harness.transport.waitForOpens(2)
        harness.transport.push(1, ready)
        assertEquals("reconnected", events.next())
        // An established stream's drop waits the 1-3 s reconnect window (2 s at 0.5), not 0.75 s.
        assertEquals(listOf(2_000L), harness.sleeps.toList())
    }

    // --- Review fixes (S1, S3, S6, S7) ---

    @Test
    fun aStreamThatOpensAndDropsAtOnceKeepsBackingOff() = runBlocking {
        val harness = Harness(random = 0.0)
        val client = harness.client()
        collect(client, listOf(room))
        for (index in 0 until 6) {
            harness.transport.waitForOpens(index + 1)
            harness.transport.push(index, ready)
            harness.transport.finish(index)
        }
        harness.transport.waitForOpens(7)
        assertEquals(listOf(1_000L, 1_000L, 2_000L, 4_000L, 8_000L, 16_000L), harness.sleeps.toList())
    }

    @Test
    fun aStreamThatStayedUpResetsTheBackoff() = runBlocking {
        val harness = Harness(random = 0.0)
        val client = harness.client()
        collect(client, listOf(room))
        for (index in 0 until 3) {
            harness.transport.waitForOpens(index + 1)
            harness.transport.push(index, ready)
            harness.transport.finish(index)
        }
        harness.transport.waitForOpens(4)
        harness.transport.push(3, ready)
        waitUntil { client.state == LiveClientState.OPEN }
        harness.clockMs += 31_000
        harness.transport.finish(3)
        harness.transport.waitForOpens(5)
        assertEquals(listOf(1_000L, 1_000L, 2_000L, 1_000L), harness.sleeps.toList())
    }

    @Test
    fun aRefusedTopicIsLeftOutLoggedOnceAndTheOthersStayLive() = runBlocking {
        val harness = Harness(refusedKeys = setOf("room"))
        val client = harness.client()
        val roomUpdates = observe(client, listOf(room))
        harness.transport.waitForOpens(1)
        // The second follower may join while the first stream opens: use the stream asking for both.
        val boardUpdates = observe(client, listOf(board))
        harness.transport.waitForOpens(2)
        waitUntil { harness.tickets.requests.size == 2 }
        harness.transport.push(1, ready)
        harness.transport.push(1, event("changed", "{\"topic\":\"env/board\"}"))
        assertEquals(listOf("live:true", "connected", "changed:board/"), List(3) { boardUpdates.next() })
        harness.transport.push(1, event("reconnect", "{}"))
        harness.transport.waitForOpens(3)
        harness.transport.push(2, ready)
        assertEquals(listOf("live:false", "live:true", "reconnected"), List(3) { boardUpdates.next() })
        delay(100)
        assertNull("the refused follower gets nothing", roomUpdates.poll())
        assertEquals(1, harness.logs.count { "refused \"room\" (resourceId abc)" in it })
    }

    @Test
    fun aFailedTicketRequestIsLoggedOnceAndBacksOffToTheCap() = runBlocking {
        val harness = Harness(random = 0.0, failures = 8)
        val client = harness.client()
        collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        assertEquals(listOf(500L, 1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L), harness.sleeps.toList())
        assertEquals(1, harness.logs.count { "liveTicket failed" in it && "not a declared live topic" in it })
    }

    @Test
    fun observeReportsLiveOnlyWhileTheStreamIsOpen() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val updates = observe(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        assertEquals(listOf("live:true", "connected"), List(2) { updates.next() })
        harness.transport.finish(0)
        assertEquals("live:false", updates.next())
        assertEquals(LiveClientState.CONNECTING, client.state)
        harness.transport.waitForOpens(2)
        harness.transport.push(1, ready)
        assertEquals(listOf("live:true", "reconnected"), List(2) { updates.next() })
        client.setActive(false)
        assertEquals("live:false", updates.next())
    }

    @Test
    fun aSlowFollowerKeepsTheNewestEvents() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val gate = CompletableDeferred<Unit>()
        val seen = Collections.synchronizedList(mutableListOf<String>())
        val job = scope.launch {
            client.follow(listOf(room)).collect { event ->
                seen.add(describe(event))
                gate.await()
            }
        }
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        waitUntil { seen.size == 1 }
        for (x in 1..200) harness.transport.push(0, event("message", "{\"topic\":\"env/room/abc\",\"data\":{\"x\":$x}}"))
        delay(200)
        gate.complete(Unit)
        waitUntil { seen.lastOrNull() == "rows:room/abc:{\"x\":200}" }
        assertTrue("older events were dropped, not the newest", seen.size <= 1 + LiveClient.BUFFER + 2)
        job.cancel()
    }

    @Test
    fun coalescePerTopicKeepsTheNewestPerTopicWhileTheCollectorIsBusy() = runBlocking {
        val other = LiveTopic("board")
        val source = Channel<LiveEvent>(Channel.UNLIMITED)
        val gate = CompletableDeferred<Unit>()
        val ran = Collections.synchronizedList(mutableListOf<String>())
        val job = scope.launch {
            flow { for (event in source) emit(event) }.coalescePerTopic().collect { event ->
                ran.add(describe(event))
                if (ran.size == 1) gate.await()
            }
        }
        source.send(LiveEvent.Changed(room))
        waitUntil { ran.size == 1 }
        source.send(LiveEvent.Changed(room))
        source.send(LiveEvent.Changed(other))
        source.send(LiveEvent.Rows(room, "{\"x\":2}"))
        delay(100)
        assertEquals(listOf("changed:room/abc"), ran.toList())
        gate.complete(Unit)
        waitUntil { ran.size >= 3 }
        delay(50)
        // At most one handover was already waiting; nothing is lost and the newest room state comes last.
        assertTrue(ran.toList() in listOf(
            listOf("changed:room/abc", "rows:room/abc:{\"x\":2}", "changed:board/"),
            listOf("changed:room/abc", "changed:room/abc", "changed:board/", "rows:room/abc:{\"x\":2}"),
        ))
        job.cancel()
    }

    // --- Off, signed out, lifecycle ---

    @Test
    fun aNullTicketLeavesTheClientInert() = runBlocking {
        val harness = Harness(ticketLimit = 0)
        val client = harness.client()
        collect(client, listOf(room))
        waitUntil { client.state == LiveClientState.OFF }
        assertEquals(0, harness.transport.openCount)
    }

    @Test
    fun noProviderLeavesTheClientIdle() = runBlocking {
        val client = LiveClient(transport = FakeTransport(), scope = scope)
        collect(client, listOf(room))
        delay(50)
        assertEquals(LiveClientState.IDLE, client.state)
    }

    @Test
    fun signedOutStopsUntilTheAppIsActiveAgain() = runBlocking {
        val harness = Harness(signedOutFirst = true)
        val client = harness.client()
        collect(client, listOf(room))
        waitUntil { client.state == LiveClientState.SIGNED_OUT }
        assertEquals(0, harness.transport.openCount)
        client.setActive(false)
        client.setActive(true)
        harness.transport.waitForOpens(1)
    }

    @Test
    fun backgroundClosesTheStreamAndForegroundReopensIt() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        harness.transport.push(0, ready)
        events.next()
        client.setActive(false)
        assertEquals(LiveClientState.PAUSED, client.state)
        waitUntil { harness.transport.isClosed(0) }
        client.setActive(true)
        harness.transport.waitForOpens(2)
        harness.transport.push(1, ready)
        assertEquals("reconnected", events.next())
    }

    @Test
    fun theLastFollowerLeavingClosesTheStream() = runBlocking {
        val harness = Harness()
        val client = harness.client()
        val events = collect(client, listOf(room))
        harness.transport.waitForOpens(1)
        events.job.cancel()
        waitUntil { harness.transport.isClosed(0) }
        waitUntil { client.state == LiveClientState.IDLE }
    }

    // --- Helpers ---

    private val ready = event("ready", "{\"topics\":[]}")

    private fun event(name: String, data: String) = listOf("event: $name", "data: $data", "")

    private class Events(val job: Job, private val channel: Channel<String>) {
        suspend fun next(): String = withTimeout(2_000) { channel.receive() }

        fun poll(): String? = channel.tryReceive().getOrNull()
    }

    private fun observe(client: LiveClient, topics: List<LiveTopic>): Events {
        val channel = Channel<String>(Channel.UNLIMITED)
        val job = scope.launch {
            client.observe(topics).collect { update ->
                channel.send(
                    when (update) {
                        is LiveUpdate.Live -> "live:${update.live}"
                        is LiveUpdate.Event -> describe(update.event)
                    },
                )
            }
        }
        return Events(job, channel)
    }

    private fun collect(client: LiveClient, topics: List<LiveTopic>): Events {
        val channel = Channel<String>(Channel.UNLIMITED)
        val job = scope.launch { client.follow(topics).collect { channel.send(describe(it)) } }
        return Events(job, channel)
    }

    private fun describe(event: LiveEvent): String = when (event) {
        LiveEvent.Connected -> "connected"
        LiveEvent.Reconnected -> "reconnected"
        is LiveEvent.Changed -> "changed:${event.topic.key}/${event.topic.resourceId ?: ""}"
        is LiveEvent.Rows -> "rows:${event.topic.key}/${event.topic.resourceId ?: ""}:${event.raw}"
    }

    /** Grants every requested topic as env/<key>[/<resourceId>], each ticket with its own URL. */
    private class FakeTickets(
        private val limit: Int?,
        private var signedOutFirst: Boolean,
        private val baseUrl: String = "https://relay.test/subscribe",
        private var failures: Int = 0,
        private val refusedKeys: Set<String> = emptySet(),
    ) {
        val requests: MutableList<List<LiveTopic>> = Collections.synchronizedList(mutableListOf())

        @Synchronized
        fun ticket(topics: List<LiveTopic>): LiveTicketGrant? {
            if (signedOutFirst) {
                signedOutFirst = false
                throw LiveSignedOutException()
            }
            if (failures > 0) {
                failures -= 1
                throw IllegalStateException("\"secrets\" is not a declared live topic.")
            }
            if (limit != null && requests.size >= limit) return null
            requests.add(topics)
            val grants = topics.filter { it.key !in refusedKeys }.map { LiveTopicGrant(it.key, it.resourceId, "env/${it.key}" + (it.resourceId?.let { id -> "/$id" } ?: "")) }
            return LiveTicketGrant("$baseUrl?ticket=t${requests.size}", grants)
        }
    }

    private inner class Harness(
        statuses: List<Int> = emptyList(),
        retryAfterSeconds: Double? = null,
        private val random: Double = 0.5,
        ticketLimit: Int? = null,
        signedOutFirst: Boolean = false,
        ticketUrl: String = "https://relay.test/subscribe",
        failures: Int = 0,
        refusedKeys: Set<String> = emptySet(),
    ) {
        val tickets = FakeTickets(ticketLimit, signedOutFirst, ticketUrl, failures, refusedKeys)
        val transport = FakeTransport(statuses, retryAfterSeconds)
        val sleeps: MutableList<Long> = Collections.synchronizedList(mutableListOf())
        val logs: MutableList<String> = Collections.synchronizedList(mutableListOf())

        @Volatile
        var clockMs = 1_000_000L

        fun client() = LiveClient(
            tickets = { tickets.ticket(it) },
            transport = transport,
            scope = scope,
            sleep = { sleeps.add(it); yield() },
            random = { random },
            nowMs = { clockMs },
            log = { logs.add(it) },
        )
    }
}

/** Opens scripted statuses first, then 200 streams the test feeds line by line. */
private class FakeTransport(
    statuses: List<Int> = emptyList(),
    private val retryAfterSeconds: Double? = null,
) : LiveTransport {
    private val statuses = ArrayDeque(statuses)
    private val channels = mutableMapOf<Int, Channel<String>>()
    private val closed = mutableSetOf<Int>()
    val openedUrls: MutableList<String> = Collections.synchronizedList(mutableListOf())

    val openCount: Int get() = openedUrls.size

    @Synchronized
    fun isClosed(index: Int) = index in closed

    override suspend fun open(url: String): LiveConnection = synchronized(this) {
        val index = openedUrls.size
        openedUrls.add(url)
        val status = statuses.removeFirstOrNull()
        if (status != null) {
            LiveConnection(status, retryAfterSeconds, read = { null })
        } else {
            openStream(index)
        }
    }

    private fun openStream(index: Int): LiveConnection {
        val channel = Channel<String>(Channel.UNLIMITED)
        channels[index] = channel
        return LiveConnection(
            status = 200,
            retryAfterSeconds = null,
            read = {
                try {
                    channel.receiveCatching().getOrNull()
                } finally {
                    if (channel.isClosedForReceive) synchronized(this) { closed.add(index) }
                }
            },
            onClose = {
                synchronized(this) { closed.add(index) }
                channel.close()
            },
        )
    }

    fun push(index: Int, lines: List<String>) {
        val channel = synchronized(this) { channels[index] }!!
        lines.forEach { channel.trySend(it) }
    }

    fun finish(index: Int) {
        synchronized(this) { channels[index] }!!.close()
    }

    suspend fun waitForOpens(count: Int) = waitUntil { openCount >= count }
}

private suspend fun waitUntil(condition: () -> Boolean) {
    withTimeout(2_000) {
        while (!condition()) delay(5)
    }
    assertTrue(condition())
}
