package com.baseapp.android

import com.baseapp.android.api.ApiClient
import com.baseapp.android.live.LiveMode
import com.baseapp.android.live.LiveQueries
import com.baseapp.android.live.LiveTicketAnswer
import com.baseapp.android.live.LiveTicketRequest
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * `live.query` end to end against a running fixture app and relay, through
 * the real ApiClient, HttpTransport.stream and LiveQueries (skipped unless
 * LIVE_FIXTURE_URL is set). The fixture's `/api/rides/:id` answers
 * `{ id, lat, lng, updatedMs }` and PUT stamps `updatedMs`; the test moves
 * the ride at 1 Hz and measures how long each move takes to arrive.
 */
class LiveQueryFixtureTest {
    @Serializable
    data class Ride(val id: String, val lat: Double, val lng: Double, val updatedMs: Double)

    @Test
    fun aMoveArrivesWithin500msAtP95WithoutPolling() = runBlocking {
        val base = System.getenv("LIVE_FIXTURE_URL")
        assumeTrue("LIVE_FIXTURE_URL is not set", base != null)
        val moves = System.getenv("LIVE_FIXTURE_MOVES")?.toIntOrNull() ?: 30
        val api = ApiClient(base!!, null)
        val live = LiveQueries(
            get = { path -> api.get<JsonElement>(path, signedIn = false) },
            ticket = { follows ->
                api.post<LiveTicketRequest, LiveTicketAnswer>(LiveQueries.ticketPath(follows), LiveTicketRequest(follows), signedIn = false)
            },
        )
        val latencies = java.util.Collections.synchronizedList(mutableListOf<Double>())
        var last = 0.0
        val reader = launch(Dispatchers.IO) {
            live.query<Ride>("/api/rides/r1", on = "rides", ids = listOf("r1")).collect { ride ->
                if (ride.updatedMs > last) {
                    if (last != 0.0) latencies.add(System.currentTimeMillis() - ride.updatedMs)
                    last = ride.updatedMs
                }
            }
        }
        repeat(100) { if (live.stats().mode != LiveMode.LIVE) delay(100) }
        val start = live.stats()
        assertEquals(LiveMode.LIVE, start.mode)
        delay(1000)
        for (n in 1..moves) {
            val connection = URL("$base/api/rides/r1").openConnection() as HttpURLConnection
            connection.requestMethod = "PUT"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write("""{"lat":${32 + n / 1000.0},"lng":-81}""".toByteArray()) }
            connection.inputStream.use { it.readBytes() }
            delay(1000)
        }
        delay(1500)
        reader.cancel()
        val sorted = latencies.sorted()
        val end = live.stats()
        val p95 = sorted[minOf(sorted.size - 1, Math.ceil(0.95 * sorted.size).toInt() - 1)]
        val result = "LIVE_FIXTURE_RESULT platform=Android(JVM) moves=$moves received=${sorted.size} " +
            "p50=${sorted[sorted.size / 2].toInt()} p95=${p95.toInt()} max=${sorted.last().toInt()} polls=${end.polls - start.polls} mode=${end.mode.wire}"
        println(result)
        System.getenv("LIVE_FIXTURE_RESULT_FILE")?.let { File(it).writeText(result) }
        live.close()
        assertEquals(moves, sorted.size)
        assertTrue("p95 $p95 ms", p95 <= 500)
        assertEquals(start.polls, end.polls)
    }
}
