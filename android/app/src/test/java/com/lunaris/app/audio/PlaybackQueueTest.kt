package com.lunaris.app.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackQueueTest {
    private fun item(id: String) = QueueItem(id, "Song $id", "Artist", null, null, 200.0)

    private fun queueOf(vararg ids: String, index: Int = 0) =
        PlaybackQueue().apply { replace(ids.map { item(it) }, index) }

    @Test fun nextMovesForward() {
        assertEquals(1, queueOf("a", "b", "c").nextIndex())
    }

    @Test fun nextIsNullAtEndWithoutRepeat() {
        assertNull(queueOf("a", "b", index = 1).nextIndex())
    }

    @Test fun repeatAllWrapsAround() {
        val q = queueOf("a", "b", index = 1).apply { repeat = "all" }
        assertEquals(0, q.nextIndex())
    }

    @Test fun emptyQueueHasNoNext() {
        assertNull(PlaybackQueue().nextIndex())
        assertNull(PlaybackQueue().current())
    }

    @Test fun prevRestartsAfterThreeSeconds() {
        assertNull(queueOf("a", "b", index = 1).prevIndex(5_000))
        assertEquals(0, queueOf("a", "b", index = 1).prevIndex(1_000))
        assertNull(queueOf("a", "b", index = 0).prevIndex(1_000))
    }

    @Test fun needsMoreNearTheEnd() {
        assertFalse(queueOf("a", "b", "c", "d", index = 0).needsMore())
        assertTrue(queueOf("a", "b", "c", "d", index = 2).needsMore())
        assertFalse(queueOf("a", "b", index = 1).apply { repeat = "all" }.needsMore())
        assertFalse(queueOf("a", "b", index = 1).apply { autoAdvance = false }.needsMore())
    }

    @Test fun appendSkipsDuplicates() {
        val q = queueOf("a", "b")
        val added = q.append(listOf(item("b"), item("c"), item("c"), item("d")))
        assertEquals(listOf("c", "d"), added.map { it.videoId })
        assertEquals(listOf("a", "b", "c", "d"), q.items.map { it.videoId })
    }

    @Test fun replaceClampsIndex() {
        val q = queueOf("a", "b", index = 9)
        assertEquals(1, q.index)
        q.replace(emptyList(), 3)
        assertEquals(-1, q.index)
    }
}
