package com.lunaris.app.audio

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.lunaris.app.MainActivity
import com.lunaris.app.R
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * The single owner of playback. ExoPlayer holds the whole queue, advances to the next item and
 * fetches more radio tracks on its own, so music keeps going with the WebView gone or the screen
 * off. The Capacitor plugin only sends commands and mirrors state.
 */
@UnstableApi
class LunarisPlaybackService : MediaSessionService() {

    private lateinit var player: ExoPlayer
    private var mediaSession: MediaSession? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private var radioFetching = false
    private var radioSeed: String? = null
    private var radioCountAtFetch = -1
    private var consecutiveErrors = 0

    private val sessionCallback = object : MediaSession.Callback {
        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> {
            // URIs are stripped when media items travel from a controller to the session.
            // requestMetadata.mediaUri survives, so rebuild from it (documented Media3 pattern).
            val rebuilt = mediaItems.map { item ->
                val uri = item.requestMetadata.mediaUri ?: item.localConfiguration?.uri
                if (uri != null) item.buildUpon().setUri(uri).build() else item
            }.toMutableList()
            return Futures.immediateFuture(rebuilt)
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            maybeExtendRadio()
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            maybeExtendRadio()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState == Player.STATE_READY) consecutiveErrors = 0
            if (playbackState == Player.STATE_ENDED) maybeExtendRadio()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) consecutiveErrors = 0
        }

        override fun onPlayerError(error: PlaybackException) {
            consecutiveErrors += 1
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                player.pause()
                return
            }
            maybeExtendRadio()
            if (player.hasNextMediaItem()) {
                player.seekToNextMediaItem()
                player.prepare()
                player.play()
            }
        }
    }

    override fun onCreate() {
        super.onCreate()

        player = ExoPlayer.Builder(this)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                /* handleAudioFocus = */ true,
            )
            .setHandleAudioBecomingNoisy(true)
            // Keeps the CPU and Wi-Fi awake while streaming, so background playback never stalls.
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        player.repeatMode = Player.REPEAT_MODE_OFF
        player.addListener(playerListener)

        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        mediaSession = MediaSession.Builder(this, player)
            .setSessionActivity(sessionActivity)
            .setCallback(sessionCallback)
            .build()

        setMediaNotificationProvider(
            DefaultMediaNotificationProvider.Builder(this)
                .setChannelId(CHANNEL_ID)
                .setChannelName(R.string.notification_channel_name)
                .setNotificationId(NOTIF_ID)
                .build(),
        )
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    // Default MediaSessionService.onTaskRemoved keeps a playing session alive when the task is
    // swiped away, and stops the service when paused. That is exactly the VidMate behaviour.

    override fun onDestroy() {
        mediaSession?.run {
            player.release()
            release()
        }
        mediaSession = null
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    /** Fetches more radio songs when the queue is running low. Main thread only. */
    private fun maybeExtendRadio() {
        if (!::player.isInitialized) return
        if (player.repeatMode == Player.REPEAT_MODE_ALL) return
        if (radioFetching) return

        val count = player.mediaItemCount
        if (count == 0) return
        val currentIndex = player.currentMediaItemIndex
        if (currentIndex < 0) return
        if (count - currentIndex > RADIO_LOOKAHEAD) return

        val apiBase = apiBase() ?: return
        val last = player.getMediaItemAt(count - 1)
        val seed = PlaybackMediaItems.videoIdOf(last) ?: return
        if (seed == radioSeed && count == radioCountAtFetch) return

        val existingIds = HashSet<String>()
        for (i in 0 until count) existingIds.add(player.getMediaItemAt(i).mediaId)

        radioFetching = true
        radioCountAtFetch = count
        ioExecutor.execute {
            val fresh = try {
                fetchRadio(apiBase, seed).filter { track ->
                    val videoId = stringOf(track, "videoId")
                    videoId.isNotBlank() && !existingIds.contains(videoId)
                }
            } catch (_: Exception) {
                emptyList()
            }

            mainHandler.post {
                radioFetching = false
                if (!::player.isInitialized) return@post
                radioSeed = seed
                if (fresh.isEmpty()) return@post
                player.addMediaItems(fresh.map { PlaybackMediaItems.build(it, apiBase) })
                if (player.playbackState == Player.STATE_ENDED) player.play()
            }
        }
    }

    private fun fetchRadio(apiBase: String, videoId: String): List<JSONObject> {
        val url = URL("${apiBase.trimEnd('/')}/api/radio/${Uri.encode(videoId)}")
        val connection = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = NETWORK_TIMEOUT_MS
            readTimeout = NETWORK_TIMEOUT_MS
            setRequestProperty("Accept", "application/json")
        }
        return try {
            if (connection.responseCode !in 200..299) return emptyList()
            val body = connection.inputStream.bufferedReader().use { it.readText() }
            val radio = JSONObject(body)
            val tracks = radio.optJSONArray("tracks") ?: return emptyList()
            (0 until tracks.length()).mapNotNull { tracks.optJSONObject(it) }
        } catch (_: Exception) {
            emptyList()
        } finally {
            connection.disconnect()
        }
    }

    private fun stringOf(json: JSONObject, key: String): String {
        if (json.isNull(key)) return ""
        return json.optString(key, "")
    }

    private fun apiBase(): String? {
        val base = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_API_BASE, null)
        return base?.takeIf { it.isNotBlank() }
    }

    companion object {
        const val PREFS = "lunaris_playback"
        const val KEY_API_BASE = "api_base"

        private const val CHANNEL_ID = "lunaris_playback"
        private const val NOTIF_ID = 1001
        private const val RADIO_LOOKAHEAD = 3
        private const val MAX_CONSECUTIVE_ERRORS = 5
        private const val NETWORK_TIMEOUT_MS = 10_000
    }
}
