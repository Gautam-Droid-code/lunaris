package com.lunaris.app.audio

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import org.json.JSONArray
import org.json.JSONObject

/**
 * Turns the app's Track JSON into Media3 items. Shared by the session and the controller plugin so
 * both always agree on ids, stream URLs and the raw track payload in extras.
 */
internal object PlaybackMediaItems {
    const val EXTRA_TRACK_JSON = "trackJson"

    fun build(track: JSONObject, apiBase: String): MediaItem {
        val videoId = stringOf(track, "videoId")
        val streamUri = "${apiBase.trimEnd('/')}/api/stream/${Uri.encode(videoId)}"

        val artist = track.optJSONArray("artists")?.let { artists ->
            (0 until artists.length())
                .mapNotNull { artists.optJSONObject(it)?.let { a -> stringOf(a, "name").takeIf { it.isNotBlank() } } }
                .joinToString(", ")
        } ?: ""

        val album = track.optJSONObject("album")?.let { stringOf(it, "name") } ?: ""
        val artwork = largestThumbnail(track.optJSONArray("thumbnails"))

        val metadata = MediaMetadata.Builder()
            .setTitle(stringOf(track, "title"))
            .setArtist(artist)
            .setAlbumTitle(album)
            .apply { if (artwork != null) setArtworkUri(Uri.parse(artwork)) }
            .setIsBrowsable(false)
            .setIsPlayable(true)
            .setExtras(Bundle().apply { putString(EXTRA_TRACK_JSON, track.toString()) })
            .build()

        return MediaItem.Builder()
            .setMediaId(videoId)
            .setUri(streamUri)
            .setRequestMetadata(
                MediaItem.RequestMetadata.Builder().setMediaUri(Uri.parse(streamUri)).build(),
            )
            .setMediaMetadata(metadata)
            .build()
    }

    fun trackJsonOf(item: MediaItem): String? = item.mediaMetadata.extras?.getString(EXTRA_TRACK_JSON)

    /**
     * Track payload for JS. Falls back to MediaMetadata when the extras bundle did not survive
     * the controller -> session round trip, so the app can always mirror the native queue.
     */
    fun trackOf(item: MediaItem): JSONObject? {
        val raw = trackJsonOf(item)
        if (!raw.isNullOrBlank()) {
            try {
                return JSONObject(raw)
            } catch (_: Exception) {
                // Rebuild from metadata below.
            }
        }
        val videoId = item.mediaId.takeIf { it.isNotBlank() } ?: return null
        val meta = item.mediaMetadata
        return JSONObject().apply {
            put("videoId", videoId)
            put("title", meta.title ?: "")
            put(
                "artists",
                JSONArray().apply {
                    val artist = meta.artist?.toString()
                    if (!artist.isNullOrBlank()) put(JSONObject().put("name", artist))
                },
            )
            val album = meta.albumTitle?.toString()
            if (!album.isNullOrBlank()) put("album", JSONObject().put("name", album))
            meta.artworkUri?.let { uri ->
                put(
                    "thumbnails",
                    JSONArray().put(
                        JSONObject().put("url", uri.toString()).put("width", 0).put("height", 0),
                    ),
                )
            }
        }
    }

    fun videoIdOf(item: MediaItem): String? {
        val raw = trackJsonOf(item)
        if (!raw.isNullOrBlank()) {
            try {
                val fromJson = stringOf(JSONObject(raw), "videoId")
                if (fromJson.isNotBlank()) return fromJson
            } catch (_: Exception) {
                // Fall back to the media id below.
            }
        }
        return item.mediaId.takeIf { it.isNotBlank() }
    }

    private fun largestThumbnail(thumbnails: JSONArray?): String? {
        if (thumbnails == null || thumbnails.length() == 0) return null
        var best: JSONObject? = null
        var bestArea = -1L
        for (i in 0 until thumbnails.length()) {
            val thumb = thumbnails.optJSONObject(i) ?: continue
            val url = stringOf(thumb, "url")
            if (url.isBlank()) continue
            val area = thumb.optLong("width", 0) * thumb.optLong("height", 0)
            if (best == null || area >= bestArea) {
                best = thumb
                bestArea = area
            }
        }
        return best?.let { stringOf(it, "url") }
    }

    private fun stringOf(json: JSONObject, key: String): String {
        if (json.isNull(key)) return ""
        return json.optString(key, "")
    }
}
