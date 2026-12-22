package com.baseapp.android.live

import com.baseapp.android.api.ApiClient
import com.baseapp.android.api.ApiException
import com.baseapp.android.api.ApiJson
import com.baseapp.android.api.HttpStream
import com.baseapp.android.api.HttpTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.serializer
import okhttp3.Request
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * `live.query`: follow the app's own GET routes (docs/live.md "Tables"), the
 * twin of web/core's `createLiveQueries` (Live/LiveQuery.ts).
 *
 *     live.query<Ride>("/api/rides/$id", on = "rides", ids = listOf(id)).collect { ride = it }
 *     live.query<List<Ride>>("/api/rides?status=requested", on = "rides").collect { open = it }
 *
 * The stream carries signals only ("row X of table T changed"); the client
 * refetches the GET, which is the only read and the only authorisation.
 * One multiplexed stream carries every follow: `ids` follow row topics
 * (`<on>:r:<id>`, plus `<on>:b` for statements too large to name rows),
 * without them the table topic `<on>:t`. More than 20 row topics in all and
 * every follow asks by table instead.
 *
 * Refetch cost never exceeds polling: one GET in flight per follow (newer
 * signals collapse into one more), row refetches only for their id, lists
 * at most once a second with 0-500 ms jitter. The ticket (POST
 * /api/_live/ticket) re-runs admission on every (re)connect. A refetch
 * answered 403 or 404, or an auth failure, drops the follow at once: its
 * flows end with that [ApiException]. Other failures are logged and the
 * follow keeps polling; nothing else reaches the collector.
 *
 * Fallback: the same GETs every 5 s +-1 s while live is off (ticket null),
 * the stream does not carry the follow, or a disconnect backs off. A relay
 * `resync`, or the stream opening again, refetches each follow once.
 * In the background ([setActive] false) the stream and the polls stop; back
 * in the foreground every follow refetches at once. [stats] counts it all
 * and the mode is logged on each change.
 *
 * [room] (docs/live.md "Rooms") rides the same ticket and stream: its topic
 * carries the room's packed frame every tick, decoded with the schema its
 * `hello` answers. [LiveRoomHandle.send] keeps only the latest input, at
 * most 2 x hz a second, never retried; snapshots carry `ackSeq`, so
 * `unacked` lists the inputs to replay. After 2 s without a frame the
 * client says `hello` again; only while the stream is refused does it
 * fetch frames itself (`polling`).
 */
class LiveQueries(
    private val get: suspend (path: String) -> JsonElement,
    private val ticket: suspend (follows: List<LiveFollowRequest>) -> LiveTicketAnswer,
    /** A POST to the app's /api (rooms: hello answers JSON, input answers 204 = null). */
    private val post: (suspend (path: String, body: JsonElement) -> JsonElement?)? = null,
    private val openStream: suspend (url: String) -> HttpStream = { url -> HttpTransport.shared.stream(streamRequest(url)) },
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val random: () -> Double = { Random.nextDouble() },
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val log: (String) -> Unit = { System.err.println(it) },
) {
    companion object {
        /** The relay's limit on topics per ticket. */
        const val MAX_TOPICS = 20

        /** The fallback poll: every 5 s +-1 s. */
        const val POLL_MS = 5_000L
        const val POLL_JITTER_MS = 1_000L

        /** A list refetches at most this often, plus up to [LIST_JITTER_MS]. */
        const val LIST_MIN_INTERVAL_MS = 1_000L
        const val LIST_JITTER_MS = 500L

        /** The app's `/api` routes followed live: GETs and the ticket through [api], the stream through `HttpTransport.stream`. */
        fun forApi(api: ApiClient): LiveQueries = LiveQueries(
            get = { path -> api.get<JsonElement>(path) },
            ticket = { follows -> api.post<LiveTicketRequest, LiveTicketAnswer>(ticketPath(follows), LiveTicketRequest(follows)) },
            post = { path, body ->
                if (path.endsWith("/input")) {
                    api.post<JsonElement, Unit>(path, body)
                    null
                } else {
                    api.post<JsonElement, JsonElement>(path, body)
                }
            },
        )

        /** A room with no frame for this long says hello again. */
        const val ROOM_GAP_MS = 2_000L

        /** POST <prefix>/_live/ticket, under the same prefix (`/api`) as the first follow's GET route. */
        fun ticketPath(follows: List<LiveFollowRequest>): String {
            val prefix = follows.firstNotNullOfOrNull { it.path }?.let { Regex("^/[^/?]+").find(it)?.value } ?: "/api"
            return "$prefix/_live/ticket"
        }

        /** The relay stream request: no `Origin` header (native tickets open only requests without one). */
        fun streamRequest(url: String): Request = Request.Builder()
            .url(url)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .build()

        /** Whether a failed refetch drops its follow (and reaches the collectors). */
        private fun drops(error: Throwable): Boolean =
            error is ApiException.Auth || (error is ApiException.Validation && error.status == 404)

        private fun statusOf(error: Throwable): Int? = when (error) {
            is ApiException.Auth -> error.status
            is ApiException.Validation -> error.status
            is ApiException.Server -> error.status
            else -> null
        }
    }

    private enum class Kind { POLL, REFETCH }

    private data class FollowKey(val path: String, val on: String, val ids: List<String>)

    private class Subscriber(val next: (JsonElement) -> Unit, val error: (Throwable) -> Unit)

    private class Follow(val key: FollowKey) {
        val path get() = key.path
        val on get() = key.on
        val ids get() = key.ids
        val subscribers = LinkedHashSet<Subscriber>()
        var value: JsonElement? = null
        var inFlight = false
        var dirty = false
        var dirtyKind = Kind.REFETCH
        var lastFetchMs: Long? = null
        var listJob: Job? = null
        var pollJob: Job? = null
    }

    private class Planned(val follow: Follow?, val request: LiveFollowRequest, val topics: List<String>, val room: RoomFollow? = null)

    private class RoomSubscriber(val next: (LiveRoomSnapshot) -> Unit, val error: (Throwable) -> Unit)

    private class RoomFollow(val name: String, val id: String) {
        val key = "$name\u0000$id"
        val topic = "room:$name:$id"
        val subscribers = LinkedHashSet<RoomSubscriber>()
        var schema: RoomSchema? = null
        var hz = 10
        var you: Int? = null
        var status = LiveRoomStatus.LIVE
        val meta = HashMap<Int, Map<String, Any>>()
        var lastTick = -1
        var lastGeneration = -1
        /** This follow's own id: the server counts `seq` per session, so a re-subscribe starts at 1. */
        val session: String = java.util.UUID.randomUUID().toString().replace("-", "").take(16)
        var seq = 0
        val unacked = ArrayDeque<Pair<Int, JsonElement>>()
        var latest: JsonElement? = null
        var hasLatest = false
        var lastSendMs: Long? = null
        var sendJob: Job? = null
        var gapJob: Job? = null
        var pollJob: Job? = null
        var helloInFlight = false
        var done = false
        /** Since when the stream has not carried the room: the fallback poll starts [ROOM_GAP_MS] later. */
        var notLiveSinceMs: Long? = null
    }

    private val lock = Any()
    private val follows = LinkedHashMap<FollowKey, Follow>()
    private val rooms = LinkedHashMap<String, RoomFollow>()
    private var stats = LiveStats(LiveMode.IDLE, 0, 0, 0)
    private var streamTopics: Map<String, Set<Follow>> = emptyMap() // relay topic -> follows it refetches
    private var roomTopics: Map<String, RoomFollow> = emptyMap() // relay topic -> the room it carries
    private var live = false
    private var opened = false
    private var active = true
    private var closed = false
    private var attempt = 0
    private var generation = 0
    private var connectJob: Job? = null
    private var retryJob: Job? = null

    /**
     * The GET's body at [path], decoded as [T], now and after every change of
     * the live table [on] (only rows [ids] when given; omit them for a list).
     * Collectors of the same path, table and ids share one follow. The flow
     * ends with an [ApiException] if the follow is dropped (403, 404, or the
     * session ended); a body that does not decode as [T] is logged and skipped.
     */
    inline fun <reified T> query(path: String, on: String, ids: List<String>? = null): Flow<T> {
        val type = serializer<T>()
        return queryJson(path, on, ids).mapNotNull { decodeOrNull(type, it, path) }
    }

    /** [query] without decoding: the GET's body as JSON. */
    fun queryJson(path: String, on: String, ids: List<String>? = null): Flow<JsonElement> = callbackFlow {
        val key = FollowKey(path, on, (ids ?: emptyList()).distinct().sorted())
        val subscriber = Subscriber(next = { trySend(it) }, error = { close(it) })
        val follow = synchronized(lock) {
            val existing = follows[key]
            if (existing != null) {
                existing.subscribers.add(subscriber)
                existing.value?.let { trySend(it) }
                existing
            } else {
                val created = Follow(key)
                follows[key] = created
                created.subscribers.add(subscriber)
                closed = false
                setMode()
                refetch(created, Kind.REFETCH)
                scheduleConnect(0)
                created
            }
        }
        awaitClose {
            synchronized(lock) {
                if (follow.subscribers.remove(subscriber) && follow.subscribers.isEmpty()) remove(follow)
            }
        }
    }.buffer(Channel.CONFLATED)

    @PublishedApi
    internal fun <T> decodeOrNull(type: KSerializer<T>, body: JsonElement, path: String): T? = try {
        ApiJson.decodeFromJsonElement(type, body)
    } catch (error: SerializationException) {
        log("[Live] GET ${path.substringBefore('?')} answered a body that does not decode (${error.message}); skipped")
        null
    } catch (error: IllegalArgumentException) {
        log("[Live] GET ${path.substringBefore('?')} answered a body that does not decode (${error.message}); skipped")
        null
    }

    fun stats(): LiveStats = synchronized(lock) { stats }

    /**
     * A live room's snapshots (docs/live.md "Rooms"), on the app's one stream.
     * The flow ends with an [ApiException] if the room refuses this user (403)
     * or does not exist (404); after the match ends it stays open, silent.
     */
    fun room(name: String, id: String): LiveRoomHandle = LiveRoomHandle(this, name, id)

    internal fun roomFlow(name: String, id: String): Flow<LiveRoomSnapshot> = callbackFlow {
        val subscriber = RoomSubscriber(next = { trySend(it) }, error = { close(it) })
        val room = synchronized(lock) {
            val key = "$name\u0000$id"
            val existing = rooms[key]
            if (existing != null) {
                existing.subscribers.add(subscriber)
                existing
            } else {
                val created = RoomFollow(name, id)
                rooms[key] = created
                created.subscribers.add(subscriber)
                closed = false
                setMode()
                hello(created, poll = false)
                scheduleConnect(0)
                created
            }
        }
        awaitClose {
            synchronized(lock) {
                if (room.subscribers.remove(subscriber) && room.subscribers.isEmpty()) removeRoom(room)
            }
        }
    }.buffer(64)

    internal fun roomSend(name: String, id: String, input: JsonElement) = synchronized(lock) {
        val room = rooms["$name\u0000$id"] ?: return@synchronized
        if (room.done) return@synchronized
        room.latest = input
        room.hasLatest = true
        if (room.sendJob != null) return@synchronized
        val wait = room.lastSendMs?.let { max(0, it + 1000L / (2 * room.hz) - nowMs()) } ?: 0
        room.sendJob = scope.launch {
            delay(wait)
            synchronized(lock) {
                room.sendJob = null
                flushInput(room)
            }
        }
    }

    /** A new stream and ticket (the signed-in user changed), keeping every follow. */
    fun reconnect() = synchronized(lock) {
        if (follows.isNotEmpty() || rooms.isNotEmpty()) {
            attempt = 0
            scheduleConnect(0)
        }
    }

    /**
     * Foreground (true) or background (false). In the background the stream
     * closes and polls stop; back in the foreground every follow refetches
     * at once and a new ticket opens the stream again.
     */
    fun setActive(isActive: Boolean) = synchronized(lock) {
        if (isActive == active) return@synchronized
        active = isActive
        if (isActive) {
            attempt = 0
            scheduleConnect(0)
            // Shown again: catch up at once, then the stream or the poll carries on.
            for (follow in follows.values.toList()) refetch(follow, if (live) Kind.REFETCH else Kind.POLL)
            for (room in rooms.values.toList()) hello(room, poll = false)
        } else {
            disconnect()
            setLive(false)
            for (follow in follows.values) {
                follow.listJob?.cancel()
                follow.listJob = null
                schedulePoll(follow)
            }
            for (room in rooms.values) scheduleRoom(room)
        }
    }

    /** Ends every follow (their flows stay open, silent) and closes the stream. */
    fun close() = synchronized(lock) {
        closed = true
        for (follow in follows.values.toList()) remove(follow)
        for (room in rooms.values.toList()) removeRoom(room)
        disconnect()
    }

    // --- Mode ---

    /** Call holding [lock]. */
    private fun setMode() {
        val mode = when {
            follows.isEmpty() && rooms.isEmpty() -> LiveMode.IDLE
            live -> LiveMode.LIVE
            else -> LiveMode.POLLING
        }
        if (mode == stats.mode) return
        stats = stats.copy(mode = mode)
        val frames = if (stats.frames > 0) ", frames ${stats.frames}" else ""
        log("[Live] ${mode.wire} (polls ${stats.polls}, refetches ${stats.refetches}, signals ${stats.signals}$frames)")
        for (follow in follows.values) schedulePoll(follow)
        for (room in rooms.values) scheduleRoom(room)
    }

    private fun setLive(next: Boolean) {
        live = next
        setMode()
    }

    /** The follows as the ticket asks for them: by table instead of by row when all topics would pass 20. */
    private fun plannedFollows(): List<Planned> {
        val all = follows.values.toList()
        val topics = HashSet<String>(rooms.values.map { it.topic })
        for (follow in all) {
            for (id in follow.ids) topics.add("${follow.on}:r:$id")
            topics.add(if (follow.ids.isNotEmpty()) "${follow.on}:b" else "${follow.on}:t")
        }
        val byTable = topics.size > MAX_TOPICS
        val roomPlans = rooms.values.filter { !it.done }.map { room ->
            Planned(null, LiveFollowRequest(room = room.name, id = room.id), listOf(room.topic), room)
        }
        return roomPlans + all.map { follow ->
            val rows = follow.ids.isNotEmpty() && !byTable
            Planned(
                follow,
                if (rows) LiveFollowRequest(follow.path, follow.on, follow.ids) else LiveFollowRequest(follow.path, follow.on),
                if (rows) follow.ids.map { "${follow.on}:r:$it" } + "${follow.on}:b" else listOf("${follow.on}:t"),
            )
        }
    }

    // --- Connection loop ---

    private fun disconnect() {
        generation += 1
        connectJob?.cancel()
        connectJob = null
        retryJob?.cancel()
        retryJob = null
        streamTopics = emptyMap()
        roomTopics = emptyMap()
    }

    /** Drops the stream and asks for a new ticket after [delayMs] (polling meanwhile). Call holding [lock]. */
    private fun scheduleConnect(delayMs: Long) {
        if (closed) return
        disconnect()
        setLive(false)
        if ((follows.isEmpty() && rooms.isEmpty()) || !active) return
        val mine = generation
        connectJob = scope.launch { run(mine, delayMs) }
    }

    private fun backoff(): Long = synchronized(lock) {
        attempt += 1
        val ceiling = min(60_000.0, 1_000 * 2.0.pow(attempt - 1))
        (ceiling / 2 + random() * ceiling / 2).toLong()
    }

    private fun current(mine: Int): Boolean = synchronized(lock) { mine == generation }

    private suspend fun run(mine: Int, initialDelayMs: Long) {
        var delayMs = initialDelayMs
        while (true) {
            if (delayMs > 0) delay(delayMs)
            delayMs = connectOnce(mine) ?: return
            synchronized(lock) {
                if (mine != generation) return
                streamTopics = emptyMap()
                roomTopics = emptyMap()
                setLive(false)
            }
        }
    }

    /** One ticket and one stream; the delay before the next ticket, or null to stop (polling carries on). */
    private suspend fun connectOnce(mine: Int): Long? {
        val plan = synchronized(lock) { if (mine != generation) return null else plannedFollows() }
        if (plan.isEmpty()) return null
        val answer = try {
            ticket(plan.map { it.request })
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (!current(mine)) return null
            log("[Live] the ticket failed (${error.message ?: error}); polling, retrying with backoff")
            return backoff()
        }
        val url = synchronized(lock) {
            if (mine != generation) return null
            val refused = answer.refused.map { it.index }.toSet()
            for (index in refused) {
                // Refused by its own GET (or a room's admit): the refetch or hello reports why (and drops it on 403/404).
                val entry = plan.getOrNull(index) ?: continue
                entry.room?.let { hello(it, poll = false) }
                entry.follow?.let { refetch(it, Kind.REFETCH) }
            }
            // Live is off (or nothing was admitted): poll, and ask again with a jittered
            // backoff (up to a minute), so a transient refusal never means polling until relaunch.
            val url = answer.ticket?.url ?: return backoff()
            if (refused.isNotEmpty()) {
                // Follows refused for now (a 503, say) are polled; a later ticket admits them again.
                val wait = backoff()
                retryJob = scope.launch {
                    delay(wait)
                    synchronized(lock) {
                        retryJob = null
                        if (mine == generation && (follows.values.any { !covered(it) } || rooms.values.any { !it.done && it.topic !in roomTopics })) {
                            scheduleConnect(0)
                        }
                    }
                }
            }
            if (!LiveClient.isStreamUrlAllowed(url)) {
                log("[Live] refusing a ticket URL that is not https (or http to localhost); polling")
                return null
            }
            val topics = LinkedHashMap<String, MutableSet<Follow>>()
            val onStream = LinkedHashMap<String, RoomFollow>()
            plan.forEachIndexed { index, entry ->
                if (index in refused) return@forEachIndexed
                entry.room?.let { onStream[it.topic] = it }
                val follow = entry.follow ?: return@forEachIndexed
                for (topic in entry.topics) topics.getOrPut(topic) { LinkedHashSet() }.add(follow)
            }
            streamTopics = topics
            roomTopics = onStream
            url
        }
        val stream = try {
            openStream(url)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (!current(mine)) return null
            return backoff()
        }
        if (!current(mine)) {
            stream.close()
            return null
        }
        return when (stream.status) {
            200 -> coroutineScope {
                // Closing the stream unblocks a read in progress when this run is cancelled.
                val closer = launch {
                    try {
                        awaitCancellation()
                    } finally {
                        stream.close()
                    }
                }
                try {
                    consume(stream, mine)
                } finally {
                    closer.cancel()
                }
            }
            401 -> {
                // The ticket expired, was spent, or predates an access change:
                // a new one at once, and back off if that keeps happening.
                val first = synchronized(lock) { attempt == 0 }
                val wait = backoff()
                if (first) 0 else wait
            }
            429 -> {
                val wait = backoff()
                val waitMs = stream.retryAfterSeconds?.let { (it * 1000).toLong() } ?: wait
                min(waitMs + (random() * 1000).toLong(), 600_000)
            }
            else -> backoff()
        }
    }

    /** Reads one open stream until it ends; the delay before the next ticket, or null when superseded. */
    private suspend fun consume(stream: HttpStream, mine: Int): Long? {
        val parser = LiveSseParser()
        var openedAtMs: Long? = null
        try {
            while (true) {
                val line = stream.readLine() ?: break
                val message = parser.feed(line) ?: continue
                synchronized(lock) {
                    if (mine != generation) return null
                    when (message.event) {
                        "ready" -> {
                            openedAtMs = nowMs()
                            val reconnected = opened
                            opened = true
                            setLive(true)
                            // Connected or reconnected: anything missed meanwhile costs one refetch.
                            for (follow in streamTopics.values.flatten().distinct()) {
                                if (reconnected || follow.value != null) refetch(follow, Kind.REFETCH)
                            }
                            // Rooms: frames come by themselves; a room without its schema says hello now.
                            for (room in roomTopics.values) {
                                if (room.schema == null) hello(room, poll = false)
                                scheduleRoom(room)
                            }
                        }
                        "changed", "message", "resync" -> {
                            val topic = field(message.data, "topic")?.jsonPrimitive?.contentOrNull
                            val room = topic?.let { roomTopics[it] }
                            if (room != null) {
                                // A frame is the room's whole state; a resync needs nothing (the next frame is complete).
                                val frame = field(message.data, "data")?.jsonPrimitive?.contentOrNull
                                if (message.event == "message" && frame != null) {
                                    stats = stats.copy(frames = stats.frames + 1)
                                    applyFrame(room, frame)
                                }
                            } else {
                                stats = stats.copy(signals = stats.signals + 1)
                                if (topic != null) for (follow in streamTopics[topic].orEmpty()) signal(follow, topic)
                            }
                        }
                        "reconnect", "revoked" -> {
                            // A relay rotation or deploy, or access changed: a new ticket
                            // applies admission again, after the relay's retry hint plus jitter.
                            val hint = field(message.data, "retryMs")?.jsonPrimitive?.longOrNull ?: parser.retryMs
                            settle(openedAtMs)
                            return LiveClient.reconnectDelayMs(hint, random())
                        }
                    }
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            // A dropped stream: fall through to the backoff below.
        }
        if (!current(mine)) return null
        settle(openedAtMs)
        val wait = backoff()
        // An established stream that drops waits at least the 1-3 s a reconnect does.
        return if (openedAtMs == null) wait else max(wait, LiveClient.reconnectDelayMs(null, random()))
    }

    /** A stream that stayed open 30 s resets the backoff; one that opened and dropped keeps backing off. */
    private fun settle(openedAtMs: Long?) = synchronized(lock) {
        if (openedAtMs != null && nowMs() - openedAtMs >= LiveClient.STABLE_MS) attempt = 0
    }

    private fun field(data: String, name: String): JsonElement? =
        runCatching { (LiveJson.parseToJsonElement(data) as? JsonObject)?.get(name) }.getOrNull()

    // --- Refetch ---

    /**
     * A signal for one follow: a row topic (`:r:`, `:b`) refetches now; the table
     * topic `:t` (lists, and rows followed by table past 20 topics) at most once a
     * second per follow, with jitter. Call holding [lock].
     */
    private fun signal(follow: Follow, topic: String) {
        if (!topic.endsWith(":t")) {
            refetch(follow, Kind.REFETCH)
            return
        }
        if (follow.listJob != null) return
        val since = follow.lastFetchMs?.let { it + LIST_MIN_INTERVAL_MS - nowMs() } ?: 0
        val wait = max(0, since) + (random() * LIST_JITTER_MS).toLong()
        follow.listJob = scope.launch {
            delay(wait)
            synchronized(lock) {
                follow.listJob = null
                refetch(follow, Kind.REFETCH)
            }
        }
    }

    /** One GET in flight per follow; a request meanwhile marks it dirty for exactly one more. Call holding [lock]. */
    private fun refetch(follow: Follow, kind: Kind) {
        if (follows[follow.key] !== follow || !active) return
        if (follow.inFlight) {
            follow.dirty = true
            follow.dirtyKind = kind
            return
        }
        follow.inFlight = true
        follow.lastFetchMs = nowMs()
        stats = if (kind == Kind.POLL) stats.copy(polls = stats.polls + 1) else stats.copy(refetches = stats.refetches + 1)
        scope.launch {
            val result = try {
                Result.success(get(follow.path))
            } catch (error: CancellationException) {
                synchronized(lock) { follow.inFlight = false }
                throw error
            } catch (error: Exception) {
                Result.failure(error)
            }
            synchronized(lock) {
                result.onSuccess { value ->
                    follow.value = value
                    for (subscriber in follow.subscribers.toList()) subscriber.next(value)
                }.onFailure { error ->
                    if (drops(error)) {
                        // No longer readable: drop the follow at once.
                        drop(follow, error)
                    } else {
                        log("[Live] GET ${follow.path.substringBefore('?')} failed (${statusOf(error) ?: error.message ?: error})")
                    }
                }
                follow.inFlight = false
                if (follow.dirty && follows[follow.key] === follow) {
                    follow.dirty = false
                    refetch(follow, follow.dirtyKind)
                }
                schedulePoll(follow)
            }
        }
    }

    /** Polls [follow] unless the open stream carries it. Call holding [lock]. */
    private fun schedulePoll(follow: Follow) {
        follow.pollJob?.cancel()
        follow.pollJob = null
        if ((live && covered(follow)) || closed || !active || follows[follow.key] !== follow) return
        val wait = POLL_MS - POLL_JITTER_MS + (random() * 2 * POLL_JITTER_MS).toLong()
        follow.pollJob = scope.launch {
            delay(wait)
            synchronized(lock) {
                follow.pollJob = null
                refetch(follow, Kind.POLL)
            }
        }
    }

    /** Whether the open stream carries a topic of this follow (a follow refused at admission is polled). */
    private fun covered(follow: Follow): Boolean = streamTopics.values.any { follow in it }

    private fun drop(follow: Follow, error: Throwable) {
        remove(follow)
        for (subscriber in follow.subscribers.toList()) subscriber.error(error)
        follow.subscribers.clear()
    }

    private fun remove(follow: Follow) {
        if (follows[follow.key] !== follow) return
        follows.remove(follow.key)
        follow.pollJob?.cancel()
        follow.listJob?.cancel()
        follow.pollJob = null
        follow.listJob = null
        streamTopics = streamTopics.mapValues { (_, set) -> set - follow }
        // The open stream may keep the removed follow's topics (harmless); the last follow closes it.
        if (follows.isEmpty() && rooms.isEmpty()) {
            disconnect()
            setLive(false)
        }
    }

    // --- Rooms ---

    private fun roomPath(room: RoomFollow, verb: String? = null): String {
        val base = "/api/_rooms/${room.name}/${room.id}"
        return if (verb == null) base else "$base/$verb"
    }

    /** The room's status, schema and latest frame: on subscribe, after a gap, and as the fallback poll. Call holding [lock]. */
    private fun hello(room: RoomFollow, poll: Boolean) {
        if (room.done || room.helloInFlight || rooms[room.key] !== room) return
        val post = post
        if (post == null && !poll) {
            log("[Live] live.room needs LiveQueries(post = ...) (LiveQueries.forApi passes it)")
            return
        }
        room.helloInFlight = true
        if (poll) stats = stats.copy(polls = stats.polls + 1)
        scope.launch {
            val result = try {
                Result.success(if (poll) get(roomPath(room)) else post!!(roomPath(room, "hello"), JsonObject(emptyMap())))
            } catch (error: CancellationException) {
                synchronized(lock) { room.helloInFlight = false }
                throw error
            } catch (error: Exception) {
                Result.failure(error)
            }
            synchronized(lock) {
                room.helloInFlight = false
                result.onSuccess { answer ->
                    val hello = answer?.let { runCatching { LiveJson.decodeFromJsonElement(LiveRoomHello.serializer(), it) }.getOrNull() }
                    if (hello != null) applyHello(room, hello)
                }.onFailure { error ->
                    if (drops(error) || (error is ApiException.Validation && error.status == 403)) {
                        dropRoom(room, error)
                    } else {
                        log("[Live] room ${room.name} hello failed (${statusOf(error) ?: error.message ?: error})")
                    }
                }
                scheduleRoom(room)
            }
        }
    }

    private fun applyHello(room: RoomFollow, hello: LiveRoomHello) {
        hello.schema?.let { room.schema = it }
        if (hello.hz > 0) room.hz = hello.hz
        hello.you?.let { room.you = it }
        room.status = LiveRoomStatus.of(hello.status)
        val frame = hello.frame
        if (frame != null) {
            applyFrame(room, frame)
        } else if (room.status == LiveRoomStatus.ENDED || room.status == LiveRoomStatus.LOST) {
            deliver(room, RoomFrame(0, room.lastTick, 0.0, room.lastGeneration, emptyList(), emptyList(), emptyList()))
        }
        if (room.status == LiveRoomStatus.ENDED || room.status == LiveRoomStatus.LOST) finishRoom(room)
    }

    private fun applyFrame(room: RoomFollow, base64: String) {
        val schema = room.schema
        if (schema == null) {
            hello(room, poll = false)
            return
        }
        val frame = try {
            RoomFrames.decodeBase64(schema, base64)
        } catch (error: Exception) {
            log("[Live] room ${room.name}: a frame did not decode (${error.message ?: error})")
            return
        }
        val ended = frame.flags and RoomFrames.FLAG_ENDED != 0
        if (frame.generation == room.lastGeneration && frame.tick <= room.lastTick && !ended) return
        if (frame.generation != room.lastGeneration) room.meta.clear()
        room.lastGeneration = frame.generation
        room.lastTick = frame.tick
        room.status = when {
            ended -> LiveRoomStatus.ENDED
            frame.flags and RoomFrames.FLAG_ENDING != 0 -> LiveRoomStatus.ENDING
            else -> LiveRoomStatus.LIVE
        }
        deliver(room, frame)
        if (ended) finishRoom(room) else scheduleRoom(room)
    }

    private fun deliver(room: RoomFollow, frame: RoomFrame) {
        for (entry in frame.meta) {
            val slot = (entry["slot"] as Int)
            room.meta[slot] = entry - "slot"
        }
        val players = frame.players.map { entry ->
            val slot = entry["slot"] as Int
            val fields = LinkedHashMap<String, Any>(room.meta[slot].orEmpty())
            fields.putAll(entry - "slot" - "ackSeq")
            LiveRoomPlayer(slot, entry["ackSeq"] as Int, fields)
        }
        val you = room.you?.let { slot -> players.firstOrNull { it.slot == slot } }
        if (you != null) room.unacked.removeAll { RoomFrames.isAcked(it.first, you.ackSeq) }
        val snapshot = LiveRoomSnapshot(
            status = room.status,
            tick = frame.tick,
            secondsLeft = frame.secondsLeft,
            generation = frame.generation,
            positionsOnly = frame.flags and RoomFrames.FLAG_POSITIONS_ONLY != 0,
            players = players,
            events = frame.events,
            you = you,
            unacked = room.unacked.toList(),
        )
        for (subscriber in room.subscribers.toList()) subscriber.next(snapshot)
    }

    /** Sends the latest input; never retried (the next input supersedes it). Call holding [lock]. */
    private fun flushInput(room: RoomFollow) {
        val post = post ?: return
        if (!room.hasLatest || room.done) return
        val input = room.latest ?: JsonNull
        room.latest = null
        room.hasLatest = false
        room.seq += 1
        room.lastSendMs = nowMs()
        val seq = room.seq
        room.unacked.addLast(seq to input)
        while (room.unacked.size > 64) room.unacked.removeFirst()
        val body = JsonObject(mapOf("session" to JsonPrimitive(room.session), "seq" to JsonPrimitive(seq), "input" to input))
        scope.launch {
            try {
                post(roomPath(room, "input"), body)
                synchronized(lock) { if (room.you == null) hello(room, poll = false) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                synchronized(lock) {
                    val status = statusOf(error)
                    if (drops(error) || status == 403) dropRoom(room, error)
                    else if (status == 409 || status == 410) hello(room, poll = false)
                }
            }
        }
    }

    /** The gap check while the stream carries the room; otherwise the fallback poll at the room's hz. Call holding [lock]. */
    private fun scheduleRoom(room: RoomFollow) {
        room.gapJob?.cancel()
        room.pollJob?.cancel()
        room.gapJob = null
        room.pollJob = null
        if (room.done || closed || !active || rooms[room.key] !== room) return
        if (live && room.topic in roomTopics) {
            room.notLiveSinceMs = null
            room.gapJob = scope.launch {
                delay(ROOM_GAP_MS)
                synchronized(lock) {
                    room.gapJob = null
                    hello(room, poll = false)
                }
            }
            return
        }
        // Not while a stream is still opening: the poll starts 2 s after the room lost (or never had) the stream.
        val since = room.notLiveSinceMs ?: nowMs().also { room.notLiveSinceMs = it }
        val wait = max(1000L / room.hz, since + ROOM_GAP_MS - nowMs())
        room.pollJob = scope.launch {
            delay(wait)
            synchronized(lock) {
                room.pollJob = null
                hello(room, poll = true)
            }
        }
    }

    private fun finishRoom(room: RoomFollow) {
        room.done = true
        room.gapJob?.cancel()
        room.pollJob?.cancel()
        room.sendJob?.cancel()
        room.gapJob = null
        room.pollJob = null
        room.sendJob = null
    }

    private fun removeRoom(room: RoomFollow) {
        if (rooms[room.key] !== room) return
        rooms.remove(room.key)
        finishRoom(room)
        roomTopics = roomTopics - room.topic
        if (follows.isEmpty() && rooms.isEmpty()) {
            disconnect()
            setLive(false)
        }
    }

    private fun dropRoom(room: RoomFollow, error: Throwable) {
        val subscribers = room.subscribers.toList()
        room.subscribers.clear()
        removeRoom(room)
        for (subscriber in subscribers) subscriber.error(error)
    }
}

/**
 * One live room: [snapshots] every tick, [send] the latest input.
 *
 *     val arena = live.room("arena", matchId)
 *     arena.snapshots.collect { snapshot = it }
 *     arena.send(Move(dx, dz, shoot))   // latest only, at most 2 x hz a second
 */
class LiveRoomHandle internal constructor(private val client: LiveQueries, val name: String, val id: String) {
    val snapshots: Flow<LiveRoomSnapshot> get() = client.roomFlow(name, id)

    /** Sends this input (only the latest is kept, at most 2 x hz a second; never retried). */
    inline fun <reified I> send(input: I) = sendJson(ApiJson.encodeToJsonElement(serializer<I>(), input))

    fun sendJson(input: JsonElement) = client.roomSend(name, id, input)
}

enum class LiveMode(val wire: String) { IDLE("idle"), LIVE("live"), POLLING("polling") }

data class LiveStats(
    val mode: LiveMode,
    /** GETs sent by the fallback poll. */
    val polls: Int,
    /** GETs sent because of a signal, a resync or a (re)connect. */
    val refetches: Int,
    /** Signals received on the stream (changed, message and resync). */
    val signals: Int,
    /** Room frames received on the stream. */
    val frames: Int = 0,
)

/** One follow as the ticket asks for it: rows when [ids] is set, else the table. */
@Serializable
data class LiveFollowRequest(
    val path: String? = null,
    val on: String? = null,
    val ids: List<String>? = null,
    /** A live room follow (`live.room`): the room's name and id instead of a path. */
    val room: String? = null,
    val id: String? = null,
)

@Serializable
data class LiveTicketRequest(val follows: List<LiveFollowRequest>)

@Serializable
data class LiveQueryTicket(val url: String, val expiresTime: String? = null)

@Serializable
data class LiveRefusal(val index: Int, val status: Int)

/** POST /api/_live/ticket's answer: a null [ticket] means poll. */
@Serializable
data class LiveTicketAnswer(
    val ticket: LiveQueryTicket? = null,
    val refused: List<LiveRefusal> = emptyList(),
    val reason: String? = null,
)
