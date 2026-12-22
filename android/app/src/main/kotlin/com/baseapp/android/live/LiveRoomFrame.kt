package com.baseapp.android.live

import kotlinx.serialization.Serializable
import java.nio.ByteBuffer
import java.util.Base64

/**
 * A live room's packed frame (docs/live.md "Rooms"), the twin of web/core's
 * Live/LiveRoomFrame.ts and the server's encoder. The schema comes from the
 * room's `hello`, so the decoder is generic:
 *
 *     header   8 B   flags u8, tick u24, tenths of a second left u16, generation u8, players u8
 *     players  n x   slot u8, ackSeq u16, then the schema's `player` fields
 *     meta     1 B   count, then per entry: slot u8 and the `meta` fields
 *     events   1 B   count, then per event the `event` fields
 *
 * Numbers decode as Double (divided by the field's scale), text as String,
 * bool as Boolean.
 */
@Serializable
data class RoomSchemaField(val name: String, val type: String, val scale: Double? = null, val max: Int? = null)

@Serializable
data class RoomSchema(
    val player: List<RoomSchemaField>,
    val meta: List<RoomSchemaField> = emptyList(),
    val event: List<RoomSchemaField> = emptyList(),
)

data class RoomFrame(
    val flags: Int,
    val tick: Int,
    val secondsLeft: Double,
    val generation: Int,
    val players: List<Map<String, Any>>,
    val meta: List<Map<String, Any>>,
    val events: List<Map<String, Any>>,
)

object RoomFrames {
    const val FLAG_ENDING = 1
    const val FLAG_ENDED = 2
    const val FLAG_POSITIONS_ONLY = 4

    fun decodeBase64(schema: RoomSchema, base64: String): RoomFrame = decode(schema, Base64.getDecoder().decode(base64))

    /** Decodes one frame; throws on a truncated frame. */
    fun decode(schema: RoomSchema, bytes: ByteArray): RoomFrame {
        val buffer = ByteBuffer.wrap(bytes) // big-endian
        fun u8() = buffer.get().toInt() and 0xff
        fun u16() = buffer.short.toInt() and 0xffff
        fun read(field: RoomSchemaField): Any {
            val scale = field.scale ?: 1.0
            return when (field.type) {
                "bool" -> u8() == 1
                "text" -> {
                    val length = u8()
                    val raw = ByteArray(length)
                    buffer.get(raw)
                    String(raw, Charsets.UTF_8)
                }
                "u8" -> u8() / scale
                "i8" -> buffer.get().toInt() / scale
                "u16" -> u16() / scale
                "i16" -> buffer.short.toInt() / scale
                "u32" -> (buffer.int.toLong() and 0xffffffffL) / scale
                else -> throw IllegalArgumentException("unknown room field type ${field.type}")
            }
        }
        val flags = u8()
        val tick = (u8() shl 16) or u16()
        val secondsLeft = u16() / 10.0
        val generation = u8()
        val players = List(u8()) {
            val entry = linkedMapOf<String, Any>("slot" to u8(), "ackSeq" to u16())
            for (field in schema.player) entry[field.name] = read(field)
            entry
        }
        val meta = List(u8()) {
            val entry = linkedMapOf<String, Any>("slot" to u8())
            for (field in schema.meta) entry[field.name] = read(field)
            entry
        }
        val events = List(u8()) {
            val entry = linkedMapOf<String, Any>()
            for (field in schema.event) entry[field.name] = read(field)
            entry
        }
        return RoomFrame(flags, tick, secondsLeft, generation, players, meta, events)
    }

    /** Whether an input's seq is acknowledged by a frame's 16-bit ackSeq. */
    fun isAcked(seq: Int, ackSeq: Int): Boolean = ((ackSeq - (seq and 0xffff)) and 0xffff) < 0x8000
}

enum class LiveRoomStatus(val wire: String) {
    LIVE("live"), ENDING("ending"), ENDED("ended"), LOST("lost");

    companion object {
        fun of(wire: String?): LiveRoomStatus = entries.firstOrNull { it.wire == wire } ?: LIVE
    }
}

/** One player in a snapshot: the declared fields and its latest meta (names, scores). */
data class LiveRoomPlayer(val slot: Int, val ackSeq: Int, val fields: Map<String, Any>) {
    operator fun get(name: String): Any? = fields[name]
    fun double(name: String): Double = (fields[name] as? Double) ?: 0.0
    fun text(name: String): String = (fields[name] as? String) ?: ""
}

/** One tick of a room, decoded. */
data class LiveRoomSnapshot(
    val status: LiveRoomStatus,
    val tick: Int,
    val secondsLeft: Double,
    /** Changes when another server process owns the room. */
    val generation: Int,
    /** The frame was over the room's cap: positions only (no meta, no events). */
    val positionsOnly: Boolean,
    val players: List<LiveRoomPlayer>,
    val events: List<Map<String, Any>>,
    /** This user's player, once they have sent input. */
    val you: LiveRoomPlayer?,
    /** This user's inputs the server has not applied yet (seq to input): replay them over [you]. */
    val unacked: List<Pair<Int, kotlinx.serialization.json.JsonElement>>,
)

/** The room's `hello` answer (and the fallback poll's). */
@Serializable
data class LiveRoomHello(
    val status: String = "live",
    val hz: Int = 10,
    val schema: RoomSchema? = null,
    val you: Int? = null,
    val secondsLeft: Double = 0.0,
    val frame: String? = null,
)
