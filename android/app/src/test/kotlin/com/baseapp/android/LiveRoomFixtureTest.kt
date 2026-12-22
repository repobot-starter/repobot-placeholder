package com.baseapp.android

import com.baseapp.android.api.ApiClient
import com.baseapp.android.api.SessionTokenProviding
import com.baseapp.android.live.LiveMode
import com.baseapp.android.live.LiveQueries
import java.io.File
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * One player of the 4-player room fixture (docs/live.md "Rooms"), through the
 * real ApiClient, HttpTransport.stream and LiveQueries (skipped unless
 * LIVE_FIXTURE_URL is set). It joins room LIVE_FIXTURE_ROOM with
 * LIVE_FIXTURE_TOKEN, waits for the harness's go (GET /_fixture/go), then
 * changes its input every 200 ms for LIVE_FIXTURE_SECONDS and measures
 * input-to-render latency (send to the first snapshot showing that input's
 * `mark`) and how many of the room's ticks it saw. Network counts are the
 * harness's (server and relay side).
 */
class LiveRoomFixtureTest {
    @Serializable
    data class Move(val dx: Int, val mark: Int)

    @Test
    fun playsAMatchLiveWithoutPolling() = runBlocking {
        val base = System.getenv("LIVE_FIXTURE_URL")
        assumeTrue("LIVE_FIXTURE_URL is not set", base != null)
        val token = System.getenv("LIVE_FIXTURE_TOKEN")!!
        val roomId = System.getenv("LIVE_FIXTURE_ROOM") ?: "match-1"
        val seconds = System.getenv("LIVE_FIXTURE_SECONDS")?.toIntOrNull() ?: 60
        val api = ApiClient(base!!, object : SessionTokenProviding {
            override suspend fun accessToken(): String = token
            override suspend fun refreshedAccessToken(rejected: String): String? = null
        })
        val live = LiveQueries.forApi(api)
        val room = live.room("arena", roomId)
        val sentAt = java.util.concurrent.ConcurrentHashMap<Int, Long>()
        val latencies = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val ticks = java.util.Collections.synchronizedSet(HashSet<Int>())
        val reader = launch(Dispatchers.IO) {
            room.snapshots.collect { snapshot ->
                ticks.add(snapshot.tick)
                val mark = snapshot.you?.double("mark")?.toInt()
                val sent = mark?.let { sentAt.remove(it) }
                if (sent != null) latencies.add(System.nanoTime() / 1_000_000 - sent)
            }
        }
        room.send(Move(0, 0)) // join before the measured window
        repeat(6000) { if (!go(base)) delay(100) } // the harness waits for every player
        assertTrue("the harness never said go", go(base))
        val start = live.stats()
        ticks.clear()
        latencies.clear()
        var changes = 0
        val until = System.nanoTime() / 1_000_000 + seconds * 1000L
        var mark = 1000
        while (System.nanoTime() / 1_000_000 < until) {
            mark += 1
            sentAt[mark] = System.nanoTime() / 1_000_000
            changes += 1
            room.send(Move(if (mark % 2 == 0) 1 else -1, mark))
            delay(200)
        }
        delay(500)
        val end = live.stats() // before the reader stops: its follow is the room's last
        reader.cancel()
        val sorted = latencies.sorted()
        val p95 = sorted[minOf(sorted.size - 1, Math.ceil(0.95 * sorted.size).toInt() - 1)]
        val result = "LIVE_ROOM_RESULT platform=Android(JVM) seconds=$seconds snapshots=${ticks.size} changes=$changes " +
            "acked=${sorted.size} p50=${sorted[sorted.size / 2]} p95=$p95 max=${sorted.last()} polls=${end.polls - start.polls} " +
            "frames=${end.frames - start.frames} mode=${end.mode.wire}"
        println(result)
        System.getenv("LIVE_FIXTURE_RESULT_FILE")?.let { File(it).writeText(result) }
        live.close()
        assertEquals(LiveMode.LIVE, end.mode)
        assertEquals(start.polls, end.polls)
        assertTrue("snapshots ${ticks.size}", ticks.size >= seconds * 10 * 95 / 100)
        assertTrue("p95 $p95 ms", p95 <= 250)
    }

    private fun go(base: String): Boolean = runCatching { URL("$base/_fixture/go").readText().contains("\"go\":true") }.getOrDefault(false)
}
