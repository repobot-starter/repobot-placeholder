package com.baseapp.android.live

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.launch

/**
 * Follows live topics while this composable is on a started screen
 * (docs/live.md):
 *
 *     // "fills" is liveTopic.ownData(): rows reach only this user.
 *     LiveEffect(listOf(LiveTopic("fills"))) { event ->
 *         when (event) {
 *             is LiveEvent.Rows -> fills = event.decode<FillsPayload>().fills
 *             else -> fills = api.fills() // changed, connected, reconnected
 *         }
 *     }
 *
 *     // A room is memberOnly: it only ever says "changed", so refetch.
 *     // Poll only while live is down.
 *     LiveEffect(listOf(LiveTopic("room", resourceId = code)), onLive = { live = it }) { room = api.room(code) }
 *
 * [onEvent] may suspend (a refetch): calls never overlap, and events that
 * arrive while one runs are kept, the newest per topic, and run once it
 * returns ([coalescePerTopic]), so the last change is never lost and a slow
 * refetch never falls behind a queue of stale ones. [onLive] is true while
 * the stream is open and carries every topic: poll only while it is false.
 *
 * Rows arrive only on publicField, workspaceShared and ownData topics; team
 * (accountData), member (memberOnly, such as rooms) and operator topics
 * deliver [LiveEvent.Changed] for now. In the background the follow stops
 * (and with no other follower the stream closes; [onLive] gets false); back
 * in the foreground it reopens with a new ticket and delivers
 * [LiveEvent.Connected]: refetch once. When live updates are off
 * (`liveTicket` returns null) nothing arrives and [onLive] stays false.
 */
@Composable
fun LiveEffect(
    topics: List<LiveTopic>,
    client: LiveClient = LiveClient.shared,
    onLive: (Boolean) -> Unit = {},
    onEvent: suspend (LiveEvent) -> Unit,
) {
    val lifecycleOwner = LocalLifecycleOwner.current
    val handler by rememberUpdatedState(onEvent)
    val liveHandler by rememberUpdatedState(onLive)
    LaunchedEffect(topics, client, lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                client.observe(topics).coalescePerTopic().collect { update ->
                    when (update) {
                        is LiveUpdate.Live -> liveHandler(update.live)
                        is LiveUpdate.Event -> handler(update.event)
                    }
                }
            } finally {
                liveHandler(false)
            }
        }
    }
}

/**
 * Hands events to a slow collector one at a time, keeping only the newest
 * per topic while it is busy ([LiveEvent.Connected] / [LiveEvent.Reconnected]
 * share one slot; [LiveUpdate.Live] has its own). A burst of changes costs
 * one more refetch, never a lost one. Use it with [LiveClient.observe] or
 * [LiveClient.follow] outside [LiveEffect].
 */
fun Flow<LiveUpdate>.coalescePerTopic(): Flow<LiveUpdate> = coalesceBy(::slotOf)

/** [coalescePerTopic] for [LiveClient.follow]'s events. */
@JvmName("coalesceEventsPerTopic")
fun Flow<LiveEvent>.coalescePerTopic(): Flow<LiveEvent> = coalesceBy { slotOf(LiveUpdate.Event(it)) }

private fun slotOf(update: LiveUpdate): String = when (update) {
    is LiveUpdate.Live -> "live"
    is LiveUpdate.Event -> when (val event = update.event) {
        LiveEvent.Connected, LiveEvent.Reconnected -> "open"
        is LiveEvent.Changed -> "topic:${event.topic.key}\u0000${event.topic.resourceId ?: ""}"
        is LiveEvent.Rows -> "topic:${event.topic.key}\u0000${event.topic.resourceId ?: ""}"
    }
}

private fun <T : Any> Flow<T>.coalesceBy(slot: (T) -> String): Flow<T> = channelFlow {
    val lock = Any()
    val pending = LinkedHashMap<String, T>()
    val wake = Channel<Unit>(Channel.CONFLATED)
    launch {
        try {
            collect { item ->
                synchronized(lock) { pending[slot(item)] = item }
                wake.trySend(Unit)
            }
        } finally {
            wake.close()
        }
    }
    for (signal in wake) {
        while (true) {
            val next = synchronized(lock) {
                val first = pending.entries.firstOrNull() ?: return@synchronized null
                pending.remove(first.key)
                first.value
            } ?: break
            send(next)
        }
    }
}.buffer(Channel.RENDEZVOUS)
