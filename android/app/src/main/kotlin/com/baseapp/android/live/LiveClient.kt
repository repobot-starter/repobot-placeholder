package com.baseapp.android.live

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * Follows live topics over the platform's relay (docs/live.md), the native
 * twin of `createLiveClient` in web/core and of the iOS LiveClient. One
 * shared stream carries every topic the app follows: followers register
 * topics, the client asks the backend for one ticket covering the union (at
 * most 20 topics), opens the stream it names and routes each event to the
 * followers of that topic.
 *
 * A ticket opens one stream once, so every (re)connect fetches a new one:
 * - `reconnect` / `revoked` from the relay: a new ticket after the relay's
 *   `retry:` hint (clamped to 1-10 s) plus up to 1 s of jitter;
 * - 401 (ticket expired, spent or revoked): a new ticket at once, then backoff;
 * - 429: waits `Retry-After`;
 * - other refusals, network errors and dropped streams: exponential backoff
 *   from 1 s to 60 s with jitter, reset only once a stream has stayed open
 *   for 30 s; an established stream that drops waits at least 1-3 s.
 * Every (re)open emits [LiveEvent.Connected] / [LiveEvent.Reconnected] so
 * followers refetch once. A null ticket (live updates off), or a stream URL
 * that is not https (http only to this machine), leaves the client inert; a
 * signed-out session, or [stop] on local sign-out, stops it until the next
 * follow or foreground.
 *
 * Refusals are scoped and logged: the server leaves a refused topic out of
 * the ticket and the others stay live; each left-out topic, and each failed
 * ticket request's message, is logged once. [observe] also reports
 * [LiveUpdate.Live]: true while the stream is open and carries all of the
 * follower's topics. Poll only while it is false.
 */
class LiveClient(
    tickets: LiveTicketProvider? = null,
    private val transport: LiveTransport = OkHttpLiveTransport(),
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val backoffBaseMs: Long = 1_000,
    private val backoffMaxMs: Long = 60_000,
    private val sleep: suspend (Long) -> Unit = { delay(it) },
    private val random: () -> Double = { Random.nextDouble() },
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val log: (String) -> Unit = { System.err.println(it) },
) {
    companion object {
        /** The app's client; AppComponents gives it the `liveTicket` provider. Without one it stays inert. */
        val shared: LiveClient by lazy { LiveClient() }

        /** The relay's limit on topics per ticket. */
        const val MAX_TOPICS = 20

        /** How long a stream must stay open before the backoff resets. */
        const val STABLE_MS = 30_000L

        /** Events buffered per follower; past it the oldest are dropped (the newest state is kept). */
        const val BUFFER = 64

        private fun describe(topic: LiveTopic): String =
            topic.resourceId?.let { "\"${topic.key}\" (resourceId $it)" } ?: "\"${topic.key}\""

        /** Whether a stream URL may carry a ticket (a bearer credential): https, or http to this machine. */
        fun isStreamUrlAllowed(url: String): Boolean {
            val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
            return when (uri.scheme?.lowercase()) {
                "https" -> true
                "http" -> uri.host?.lowercase() in setOf("localhost", "127.0.0.1", "[::1]", "::1")
                else -> false
            }
        }

        /**
         * The wait after the relay's `reconnect` / `revoked`: its `retry:` hint
         * clamped to 1-10 s plus up to 1 s of jitter; 1-3 s without a hint.
         */
        fun reconnectDelayMs(hintMs: Long?, random: Double): Long {
            if (hintMs == null) return 1_000 + (random * 2_000).toLong()
            return hintMs.coerceIn(1_000, 10_000) + (random * 1_000).toLong()
        }
    }

    private class Follower(val topics: Set<LiveTopic>, val send: (LiveUpdate) -> Unit) {
        /** Has this follower seen a stream open (so the next open is a reconnect)? */
        var connected = false

        /** The last [LiveUpdate.Live] value sent. */
        var live = false
    }

    private val lock = Any()
    private var tickets: LiveTicketProvider? = tickets
    private val followers = LinkedHashMap<String, Follower>()
    private var grants: Map<String, LiveTopicGrant> = emptyMap()
    private var connectedTopics: Set<LiveTopic> = emptySet()
    private var active = true
    private var attempt = 0
    private var generation = 0
    private var job: Job? = null
    private val logged = HashSet<String>()

    @Volatile
    var state: LiveClientState = LiveClientState.IDLE
        private set(value) {
            field = value
            publishLive()
        }

    /** Sets (or clears) how tickets are fetched; reconnects followers. */
    fun setTicketProvider(provider: LiveTicketProvider?) = synchronized(lock) {
        tickets = provider
        if (state != LiveClientState.PAUSED) state = LiveClientState.IDLE
        restart()
    }

    /**
     * Local sign-out: closes the stream now (its ticket belonged to the user
     * who left) and stays stopped until the next follow or foreground.
     * AuthComponent.signOut calls it.
     */
    fun stop() = synchronized(lock) {
        cancelRun()
        if (state != LiveClientState.OFF) state = LiveClientState.SIGNED_OUT
    }

    /**
     * Follows [topics] while the flow is collected. Never throws. A slow
     * collector keeps the newest [BUFFER] events (older ones are dropped);
     * [coalescePerTopic] (which [LiveEffect] uses) keeps it from falling behind.
     */
    fun follow(topics: List<LiveTopic>): Flow<LiveEvent> =
        observe(topics).mapNotNull { (it as? LiveUpdate.Event)?.event }

    /**
     * [follow] plus [LiveUpdate.Live] whenever it changes: true while the
     * stream is open and carries every one of [topics]; false while it is
     * connecting, backing off, paused, off, signed out or refused a topic.
     * Starts false (not sent). Poll only while it is false.
     */
    fun observe(topics: List<LiveTopic>): Flow<LiveUpdate> = callbackFlow {
        val wanted = topics.toSet()
        if (wanted.isEmpty()) {
            close()
            return@callbackFlow
        }
        val id = UUID.randomUUID().toString()
        synchronized(lock) {
            val before = wantedTopics().toSet()
            val follower = Follower(wanted) { update -> trySend(update) }
            followers[id] = follower
            val grew = !before.containsAll(wantedTopics())
            when {
                state == LiveClientState.OPEN && !grew && connectedTopics.containsAll(wanted) -> {
                    // The open stream already carries these topics: tell the
                    // new follower it is connected, so it fetches once.
                    follower.connected = true
                    trySend(LiveUpdate.Event(LiveEvent.Connected))
                    publishLive()
                }
                state == LiveClientState.CONNECTING && !grew -> Unit
                state == LiveClientState.PAUSED || state == LiveClientState.OFF -> Unit
                else -> {
                    attempt = 0
                    restart()
                }
            }
        }
        awaitClose { unfollow(id) }
    }.buffer(BUFFER, BufferOverflow.DROP_OLDEST)

    /**
     * Foreground (true) or background (false). In the background the stream
     * closes; back in the foreground it reopens and followers get
     * [LiveEvent.Reconnected]. LiveEffect follows only while its screen is
     * started, which closes the stream the same way.
     */
    fun setActive(isActive: Boolean) = synchronized(lock) {
        if (isActive == active) return@synchronized
        active = isActive
        if (isActive) {
            state = LiveClientState.IDLE
            attempt = 0
            restart()
        } else {
            cancelRun()
            if (state != LiveClientState.OFF) state = LiveClientState.PAUSED
        }
    }

    private fun unfollow(id: String) = synchronized(lock) {
        if (followers.remove(id) == null) return@synchronized
        if (followers.isEmpty()) {
            cancelRun()
            if (state != LiveClientState.OFF && state != LiveClientState.PAUSED) state = LiveClientState.IDLE
        }
    }

    private fun wantedTopics(): List<LiveTopic> {
        val union = LinkedHashSet<LiveTopic>()
        for (follower in followers.values) {
            union.addAll(follower.topics.sortedWith(compareBy({ it.key }, { it.resourceId ?: "" })))
        }
        return union.take(MAX_TOPICS)
    }

    /** Tells every follower with a granted topic that the stream (re)opened. */
    private fun announceOpen() {
        for (follower in followers.values) {
            if (follower.topics.none { it in connectedTopics }) continue
            follower.send(LiveUpdate.Event(if (follower.connected) LiveEvent.Reconnected else LiveEvent.Connected))
            follower.connected = true
        }
    }

    private fun dispatch(topic: LiveTopic, event: LiveEvent) {
        for (follower in followers.values) {
            if (topic in follower.topics) follower.send(LiveUpdate.Event(event))
        }
    }

    /** Sends [LiveUpdate.Live] to each follower whose answer changed. Call holding [lock]. */
    private fun publishLive() {
        for (follower in followers.values) {
            val live = state == LiveClientState.OPEN && connectedTopics.containsAll(follower.topics)
            if (live == follower.live) continue
            follower.live = live
            follower.send(LiveUpdate.Live(live))
        }
    }

    private fun setConnected(topics: Set<LiveTopic>) {
        connectedTopics = topics
        publishLive()
    }

    /** Logs [message] the first time [key] is seen (never a ticket or URL). */
    private fun logOnce(key: String, message: () -> String) {
        val first = synchronized(lock) { logged.add(key) }
        if (first) log(message())
    }

    // --- Connection loop ---

    private fun cancelRun() {
        generation += 1
        job?.cancel()
        job = null
        setConnected(emptySet())
    }

    private fun restart(delayMs: Long = 0) {
        cancelRun()
        if (!active || tickets == null || followers.isEmpty()) return
        val mine = generation
        job = scope.launch { run(mine, delayMs) }
    }

    private fun nextBackoff(): Long = synchronized(lock) {
        attempt += 1
        val ceiling = min(backoffMaxMs.toDouble(), backoffBaseMs * 2.0.pow(attempt - 1))
        (ceiling / 2 + random() * ceiling / 2).toLong()
    }

    private fun current(mine: Int): Boolean = synchronized(lock) { mine == generation }

    private suspend fun run(mine: Int, initialDelayMs: Long) {
        var delayMs = initialDelayMs
        while (current(mine) && scope.isActive) {
            if (delayMs > 0) {
                sleep(delayMs)
                if (!current(mine)) return
            }
            val (topics, provider) = synchronized(lock) {
                val topics = wantedTopics()
                if (topics.isEmpty() || tickets == null) {
                    state = LiveClientState.IDLE
                    return
                }
                state = LiveClientState.CONNECTING
                topics to tickets!!
            }
            val ticket = try {
                provider.ticket(topics)
            } catch (error: CancellationException) {
                throw error
            } catch (error: LiveSignedOutException) {
                synchronized(lock) { if (mine == generation) state = LiveClientState.SIGNED_OUT }
                return
            } catch (error: Exception) {
                if (!current(mine)) return
                // Logged once per message (a refused topic set, an outage), then
                // retried with the capped backoff: never silent, never a tight loop.
                val message = error.message ?: error.toString()
                logOnce("error:$message") {
                    "[Live] liveTicket failed for ${topics.joinToString { describe(it) }}: $message. " +
                        "Retrying with backoff; keep polling meanwhile."
                }
                delayMs = nextBackoff()
                continue
            }
            synchronized(lock) {
                if (mine != generation) return
                if (ticket == null) {
                    state = LiveClientState.OFF
                    return
                }
                if (!isStreamUrlAllowed(ticket.url)) {
                    // Never send a ticket in clear text: a misconfigured relay URL stays off.
                    System.err.println("[Live] refusing a ticket URL that is not https (or http to localhost)")
                    state = LiveClientState.OFF
                    return
                }
                grants = ticket.topics.associateBy { it.topic }
            }
            val granted = ticket!!.topics.map { it.liveTopic }.toSet()
            for (topic in topics) {
                if (topic in granted) continue
                // The server refused this topic alone: the others stay live.
                logOnce("topic:${topic.key}\u0000${topic.resourceId ?: ""}") {
                    "[Live] the server refused ${describe(topic)} (undeclared, not allowed for this user, or a wrong " +
                        "resourceId); its followers get no live events and should keep polling. The other topics stay live."
                }
            }
            val connection = try {
                transport.open(ticket!!.url)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (!current(mine)) return
                delayMs = nextBackoff()
                continue
            }
            if (!current(mine)) {
                connection.close()
                return
            }
            delayMs = when (connection.status) {
                200 -> {
                    coroutineScope {
                        // Closing the connection unblocks a read in progress when this run is cancelled.
                        val closer = launch {
                            try {
                                awaitCancellation()
                            } finally {
                                connection.close()
                            }
                        }
                        try {
                            consume(connection, mine, granted)
                        } finally {
                            closer.cancel()
                        }
                    }
                }
                401 -> {
                    // The ticket expired, was spent, or predates an access change:
                    // a new one at once, and back off if that keeps happening.
                    val first = synchronized(lock) { attempt == 0 }
                    val backoff = nextBackoff()
                    if (first) 0 else backoff
                }
                429 -> {
                    val backoff = nextBackoff()
                    val waitMs = connection.retryAfterSeconds?.let { (it * 1000).toLong() } ?: backoff
                    min(waitMs + (random() * 1000).toLong(), 600_000)
                }
                else -> nextBackoff()
            }
        }
    }

    /** Reads one open stream until it ends; returns the delay before the next ticket. */
    private suspend fun consume(connection: LiveConnection, mine: Int, granted: Set<LiveTopic>): Long {
        val parser = LiveSseParser()
        var openedAtMs: Long? = null

        /** After the stream ends: one that stayed up resets the backoff; one that opened and dropped keeps backing off. */
        fun settle() = synchronized(lock) {
            val opened = openedAtMs
            if (opened != null && nowMs() - opened >= STABLE_MS) attempt = 0
            if (mine == generation) {
                if (state == LiveClientState.OPEN) state = LiveClientState.CONNECTING
                setConnected(emptySet())
            }
        }
        try {
            while (true) {
                val line = connection.readLine() ?: break
                val message = parser.feed(line) ?: continue
                synchronized(lock) {
                    if (mine != generation) return 0
                    when (message.event) {
                        "ready" -> {
                            openedAtMs = nowMs()
                            state = LiveClientState.OPEN
                            setConnected(granted)
                            announceOpen()
                        }
                        "changed" -> grantIn(message.data)?.let { dispatch(it.liveTopic, LiveEvent.Changed(it.liveTopic)) }
                        "message" -> messageIn(message.data)?.let { (grant, raw) ->
                            val topic = grant.liveTopic
                            dispatch(topic, if (raw != null) LiveEvent.Rows(topic, raw) else LiveEvent.Changed(topic))
                        }
                        "reconnect", "revoked" -> {
                            // A relay rotation or deploy, or access changed: a new
                            // ticket applies the topic rules again, after the relay's
                            // retry hint (jittered per stream) plus our own jitter.
                            settle()
                            return reconnectDelayMs(parser.retryMs, random())
                        }
                    }
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            // A dropped stream: fall through to the backoff below.
        }
        settle()
        val backoff = nextBackoff()
        // An established stream that drops (a relay crash) waits at least the
        // 1-3 s a reconnect does, so every client does not return at once.
        return if (openedAtMs == null) backoff else maxOf(backoff, reconnectDelayMs(null, random()))
    }

    private fun objectIn(data: String): JsonObject? =
        runCatching { LiveJson.parseToJsonElement(data) as? JsonObject }.getOrNull()

    private fun grantIn(data: String): LiveTopicGrant? =
        objectIn(data)?.get("topic")?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }?.let { grants[it] }

    /** The grant and the rows (as JSON) of a `message` event; rows null when it carried none. */
    private fun messageIn(data: String): Pair<LiveTopicGrant, String?>? {
        val parsed = objectIn(data) ?: return null
        val topic = parsed["topic"]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() } ?: return null
        val grant = grants[topic] ?: return null
        val rows = parsed["data"]
        return grant to (if (rows == null || rows is JsonNull) null else rows.toString())
    }
}
