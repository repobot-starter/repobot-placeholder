package com.baseapp.android.live

import java.io.IOException

/** One server-sent event. */
data class LiveSseMessage(val event: String, val data: String)

/**
 * A stream that broke the relay's format: a line, or one event's data, over
 * [LiveSseParser.MAX_BYTES]. The relay never sends that much (its data is at
 * most 16 KB), so the stream is dropped and reconnects with a new ticket
 * instead of growing memory without bound.
 */
class LiveStreamTooLargeException : IOException("live stream line or event over ${LiveSseParser.MAX_BYTES} bytes")

/**
 * The server-sent events line format (the subset the relay uses): `event:`,
 * `data:` (several lines join with "\n"), `retry:`, `:` comments (the relay's
 * `: hb` heartbeat); a blank line ends an event. Feed it one line at a time,
 * without the line terminator.
 */
class LiveSseParser {
    companion object {
        /** The most one line, or one event's data, may hold (256 KB). */
        const val MAX_BYTES = 256 * 1024
    }

    private var event = ""
    private val dataLines = mutableListOf<String>()
    private var dataBytes = 0
    private var hasData = false

    /** The latest `retry:` hint in milliseconds. */
    var retryMs: Long? = null
        private set

    /** The event a blank line completes, or null. Throws [LiveStreamTooLargeException] past [MAX_BYTES]. */
    fun feed(rawLine: String): LiveSseMessage? {
        val line = rawLine.removeSuffix("\r")
        if (line.isEmpty()) {
            val message = if (hasData || event.isNotEmpty()) {
                LiveSseMessage(event.ifEmpty { "message" }, dataLines.joinToString("\n"))
            } else {
                null
            }
            event = ""
            dataLines.clear()
            dataBytes = 0
            hasData = false
            return message
        }
        if (line.startsWith(":")) return null
        val colon = line.indexOf(':')
        val field = if (colon >= 0) line.substring(0, colon) else line
        val value = if (colon >= 0) line.substring(colon + 1).removePrefix(" ") else ""
        when (field) {
            "event" -> event = value
            "data" -> {
                dataBytes += value.toByteArray(Charsets.UTF_8).size + 1
                if (dataBytes > MAX_BYTES) throw LiveStreamTooLargeException()
                dataLines.add(value)
                hasData = true
            }
            "retry" -> value.toLongOrNull()?.takeIf { it >= 0 }?.let { retryMs = it }
        }
        return null
    }
}
