package com.baseapp.android.live

import kotlinx.serialization.json.Json

// Live updates (docs/live.md): the app follows declared topics through the
// platform's relay instead of polling. Kernel-owned and refresh-managed; the
// app calls LiveEffect(...) (LiveEffect.kt) or LiveClient.shared.follow(...).

/** A topic to follow: a key declared in the backend's Services/Live/LiveTopics.ts, plus the resource for memberOnly topics. */
data class LiveTopic(val key: String, val resourceId: String? = null)

/** One topic the server granted, with the relay's name for it (events carry that name as `topic`). */
data class LiveTopicGrant(val key: String, val resourceId: String?, val topic: String) {
    val liveTopic: LiveTopic get() = LiveTopic(key, resourceId)
}

/** What `liveTicket` returns: the stream URL (the single-use ticket is in it) and the granted topics. */
data class LiveTicketGrant(val url: String, val topics: List<LiveTopicGrant>)

/**
 * Asks the app's backend for one ticket covering the topics (the `liveTicket`
 * mutation). Returns null when live updates are off for the app: the client
 * then stays inert and the app keeps its own refresh. Throws
 * [LiveSignedOutException] when there is no session (a guest session is enough).
 */
fun interface LiveTicketProvider {
    suspend fun ticket(topics: List<LiveTopic>): LiveTicketGrant?
}

/** No signed-in session: the client stops until the next follow or foreground. */
class LiveSignedOutException : Exception("Live updates need a signed-in user.")

/** The JSON settings [LiveEvent.Rows.decode] uses by default. */
val LiveJson: Json = Json { ignoreUnknownKeys = true }

sealed class LiveEvent {
    /** The stream opened: refetch once. */
    object Connected : LiveEvent()

    /** The stream opened again after a drop, a relay rotation or a return to the foreground: refetch once. */
    object Reconnected : LiveEvent()

    /** The server says this topic changed: refetch it. */
    data class Changed(val topic: LiveTopic) : LiveEvent()

    /** The new state arrived with the event, as JSON. */
    data class Rows(val topic: LiveTopic, val raw: String) : LiveEvent() {
        inline fun <reified T> decode(json: Json = LiveJson): T = json.decodeFromString(raw)
    }
}

/** What [LiveClient.observe] delivers: the events of [LiveClient.follow], plus whether live covers the follower. */
sealed class LiveUpdate {
    data class Event(val event: LiveEvent) : LiveUpdate()

    /**
     * True while the stream is open and carries every followed topic; false
     * while it is down, paused, off, signed out or refused a topic. Poll only
     * while it is false.
     */
    data class Live(val live: Boolean) : LiveUpdate()
}

enum class LiveClientState { IDLE, CONNECTING, OPEN, PAUSED, OFF, SIGNED_OUT }
