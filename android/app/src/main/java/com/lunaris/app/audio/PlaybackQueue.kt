package com.lunaris.app.audio

/** One song in the phone-side queue. `raw` is the song as JSON, kept for songs the phone added. */
data class QueueItem(
    val videoId: String,
    val title: String?,
    val artist: String?,
    val album: String?,
    val artworkUrl: String?,
    val durationSeconds: Double?,
    val raw: String? = null,
)

/**
 * The play queue as the phone sees it. Pure Kotlin (no Android), so it is unit tested.
 *
 * The web app owns the queue while it is on screen and sends every change here. When the screen
 * is off, Android slows the web page down, so the phone moves to the next song on its own using
 * this copy and tells the web app afterwards.
 */
class PlaybackQueue {
    var items: List<QueueItem> = emptyList()
        private set
    var index: Int = -1
    /** "off", "all" or "one". */
    var repeat: String = "off"
    /** False while following someone else in a group session: they pick the songs. */
    var autoAdvance: Boolean = true
    /** Sleep timer: stop when the current song ends. */
    var stopAfterCurrent: Boolean = false
    /** Bumped by the web app each time it jumps to a song; echoed back so stale news is ignored. */
    var version: Int = 0

    fun replace(newItems: List<QueueItem>, newIndex: Int) {
        items = newItems
        index = if (newItems.isEmpty()) -1 else newIndex.coerceIn(0, newItems.size - 1)
    }

    fun current(): QueueItem? = items.getOrNull(index)

    /** Index of the song that plays after this one, or null at the end of the queue. */
    fun nextIndex(): Int? {
        if (items.isEmpty()) return null
        if (index + 1 < items.size) return index + 1
        return if (repeat == "all") 0 else null
    }

    fun upcoming(): QueueItem? = nextIndex()?.let { items[it] }

    /** Index for "previous", or null to restart the current song instead. */
    fun prevIndex(positionMs: Long): Int? {
        if (positionMs > RESTART_AFTER_MS || index <= 0) return null
        return index - 1
    }

    /** True when the queue is about to run out and more songs should be fetched. */
    fun needsMore(): Boolean = autoAdvance && repeat != "all" && items.isNotEmpty() &&
        index >= items.size - 2

    /** Adds songs that are not already queued. Returns the ones actually added. */
    fun append(newItems: List<QueueItem>): List<QueueItem> {
        val seen = items.mapTo(HashSet()) { it.videoId }
        val fresh = newItems.filter { seen.add(it.videoId) }
        if (fresh.isNotEmpty()) items = items + fresh
        return fresh
    }

    companion object {
        const val RESTART_AFTER_MS = 3_000L
    }
}
