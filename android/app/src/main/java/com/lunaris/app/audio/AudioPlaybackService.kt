package com.lunaris.app.audio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import android.os.Handler
import android.os.Looper
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class AudioPlaybackService : Service() {

    inner class LocalBinder : Binder() {
        fun getService(): AudioPlaybackService = this@AudioPlaybackService
    }

    private val binder = LocalBinder()
    private val mainHandler = Handler(Looper.getMainLooper())
    // User-Agent is switched per song: YouTube stream URLs must be fetched with the UA of the
    // client that produced them.
    private val httpFactory = DefaultHttpDataSource.Factory()
        .setUserAgent(YouTubeAudioResolver.BROWSER_USER_AGENT)
        .setAllowCrossProtocolRedirects(true)
    // Bumped on every load() so a slow lookup for an old song can't replace a newer one.
    private var loadGeneration = 0
    private var player: ExoPlayer? = null
    private var mediaSession: MediaSessionCompat? = null
    private var listener: PlaybackListener? = null

    private var currentTitle: String? = null
    private var currentArtist: String? = null
    private var currentAlbum: String? = null
    private var currentArtworkUrl: String? = null
    // Cover art of the current song only; cleared on every load() so an old cover never shows.
    private var currentArtwork: Bitmap? = null
    private var currentVideoId: String? = null
    private var currentFallbackUrl: String? = null
    // The load() whose stream is in the player. Events from an older stream are ignored.
    private var streamGeneration = -1
    private var currentDurationSeconds: Double? = null
    // Quiet retries for the current song when its stream breaks: first a fresh link for the
    // same upload, then another upload of the same song. Reset on every load().
    private var retries = 0
    // True when nothing on YouTube worked and the music service is the stream: retrying the
    // same lookups again would only keep the user waiting.
    private var usingFallback = false

    // The queue lives here too, so the next song starts even when Android has put the web page
    // to sleep (screen off, app in the background). See PlaybackQueue.
    private val queue = PlaybackQueue()
    /** The site's address, e.g. https://lunaris-droid-nerds.vercel.app (for radio + reports). */
    private var baseUrl: String? = null
    private var skipsInARow = 0
    // Between songs the player is stopped, so it holds no wake lock; with the screen off the
    // phone could fall asleep mid-lookup and the next song would never start. Hold our own.
    private val lookupWakeLock: PowerManager.WakeLock? by lazy {
        try {
            (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lunaris:song-lookup")
                .apply { setReferenceCounted(false) }
        } catch (e: Exception) {
            Log.w(TAG, "No wake lock", e)
            null
        }
    }
    private var extending = false
    // Stream links found ahead of time for the next song, so it starts at once. videoId -> (link, when).
    private val prefetched = ConcurrentHashMap<String, Pair<YouTubeAudioResolver.Resolved, Long>>()
    private val prefetching: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val http: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    interface PlaybackListener {
        fun onStateChanged(state: String)
        fun onTimeChanged(seconds: Double)
        fun onDurationChanged(seconds: Double)
        fun onError(message: String)
        /** The phone moved to another song in the queue by itself. */
        fun onTrackChanged(index: Int, videoId: String, version: Int)
        /** The phone fetched more songs for the queue (JSON array of tracks). */
        fun onQueueExtended(tracksJson: String)
        /** A song couldn't play at all and was skipped. */
        fun onSkipped(title: String)
        /** Too many songs in a row couldn't play; playback stopped. */
        fun onGaveUp()
    }

    fun setListener(l: PlaybackListener?) { listener = l }

    override fun onCreate() {
        super.onCreate()
        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build().apply {
            addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (streamGeneration != loadGeneration) return
                    when (playbackState) {
                        Player.STATE_READY -> {
                            listener?.onDurationChanged(duration.toDouble() / 1000.0)
                            listener?.onStateChanged(if (isPlaying) "playing" else "paused")
                            updatePlaybackState()
                            publishMetadata()
                            prefetchNext()
                        }
                        Player.STATE_BUFFERING -> listener?.onStateChanged("buffering")
                        Player.STATE_ENDED -> {
                            // A stream that stops well before the song's end was cut off by
                            // YouTube or the network: pick it up again instead of skipping.
                            val dur = duration
                            val pos = currentPosition
                            if (dur > 0 && pos < dur - 5_000 && retryStream(pos)) return
                            onSongEnded()
                        }
                        Player.STATE_IDLE -> {}
                    }
                }
                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    if (streamGeneration != loadGeneration) return
                    if (isPlaying) skipsInARow = 0
                    listener?.onStateChanged(if (isPlaying) "playing" else "paused")
                    updatePlaybackState()
                }
                override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                    if (streamGeneration != loadGeneration) return
                    Log.w(TAG, "Playback error, code ${error.errorCode}", error)
                    // Stream links expire and phones drop network; get a fresh link and carry on
                    // from the same spot once before telling the app the song can't play.
                    if (retryStream(currentPosition)) return
                    report("stream_error", "code ${error.errorCode}: ${error.message}")
                    songFailed(error.message ?: "playback error")
                }
            })
        }
        mediaSession = MediaSessionCompat(this, "Lunaris").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() { player?.play(); updatePlaybackState() }
                override fun onPause() { player?.pause(); updatePlaybackState() }
                // Handled here, not in the web page, so the buttons work with the screen off.
                override fun onSkipToNext() {
                    if (ownsQueue()) skipToNext() else listener?.onStateChanged("next")
                }
                override fun onSkipToPrevious() {
                    if (ownsQueue()) skipToPrevious() else listener?.onStateChanged("prev")
                }
                override fun onSeekTo(pos: Long) { player?.seekTo(pos); updatePlaybackState() }
                override fun onStop() { player?.stop(); updatePlaybackState() }
            })
            isActive = true
        }
        updatePlaybackState()
        // Must promote within a few seconds of startForegroundService(), or Android kills the app.
        promoteToForeground(buildNotification("Lunaris", "Ready"))
    }

    // FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK and the 3-arg startForeground() only exist on
    // API 29+. Referencing them on older phones throws at runtime, so guard by API level, and
    // never let a refused promotion take the whole app down.
    private fun promoteToForeground(notification: Notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            } else {
                startForeground(NOTIF_ID, notification)
            }
        } catch (e: Exception) {
            Log.e(TAG, "startForeground failed", e)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder = binder

    fun load(
        url: String,
        title: String?,
        artist: String?,
        album: String?,
        artworkUrl: String?,
        durationSeconds: Double? = null,
    ) {
        currentDurationSeconds = durationSeconds
        retries = 0
        usingFallback = false
        currentTitle = title
        currentArtist = artist
        currentAlbum = album
        currentArtworkUrl = artworkUrl
        currentArtwork = null
        val generation = ++loadGeneration
        // Stop the previous song right away; play() keeps playWhenReady set, so the new one
        // starts as soon as its stream is found.
        player?.stop()
        player?.clearMediaItems()
        val videoId = YouTubeAudioResolver.videoIdFrom(url)
        currentVideoId = videoId
        currentFallbackUrl = url
        if (videoId == null) {
            startStream(generation, url, YouTubeAudioResolver.BROWSER_USER_AGENT, 0L)
        } else {
            resolveAndStart(generation, videoId, url, 0L, skipOriginal = false)
        }
        listener?.onStateChanged("buffering")
        mediaSession?.isActive = true
        // Show the new song everywhere at once (notification, lock screen), then add its cover.
        publishMetadata()
        updatePlaybackState()
        promoteToForeground(buildNotification())
        loadArtwork(generation, artworkUrl)
    }

    private fun resolveAndStart(
        generation: Int,
        videoId: String,
        fallbackUrl: String,
        startAtMs: Long,
        skipOriginal: Boolean,
    ) {
        val title = currentTitle
        val artist = currentArtist
        val duration = currentDurationSeconds
        try { lookupWakeLock?.acquire(60_000) } catch (_: Exception) { }
        thread(name = "resolve-$videoId") {
            // Find the audio on the phone itself; YouTube blocks the Vercel server as a bot.
            // A failed lookup is often a hiccup, so try twice. If this upload really won't play,
            // look for another upload of the same song before giving up on it.
            val ahead = if (skipOriginal) null else prefetched.remove(videoId)
                ?.takeIf { System.currentTimeMillis() - it.second < PREFETCH_MAX_AGE_MS }?.first
            val resolved = ahead ?: (if (skipOriginal) null else {
                YouTubeAudioResolver.resolve(videoId)
                    ?: run { Thread.sleep(700); YouTubeAudioResolver.resolve(videoId) }
            }) ?: run {
                if (generation != loadGeneration) null
                else YouTubeAudioResolver.resolveAlternative(title, artist, duration, videoId)
                    ?.also { report("used_other_upload", null, videoId, title) }
            }
            if (resolved == null && generation == loadGeneration) {
                report("no_stream_found", null, videoId, title)
            }
            mainHandler.post {
                // The player keeps the phone awake from here (WAKE_MODE_NETWORK).
                try { lookupWakeLock?.let { if (it.isHeld) it.release() } } catch (_: Exception) { }
                if (generation != loadGeneration) return@post
                if (resolved != null) {
                    usingFallback = false
                    startStream(generation, resolved.url, resolved.userAgent, startAtMs)
                } else {
                    // Last resort: the music service (works when YouTube isn't blocking it).
                    usingFallback = true
                    startStream(generation, fallbackUrl, YouTubeAudioResolver.BROWSER_USER_AGENT, startAtMs)
                }
            }
        }
    }

    /** Gets a fresh stream for the current song and resumes at [positionMs]. False once out of tries. */
    private fun retryStream(positionMs: Long): Boolean {
        val generation = loadGeneration
        val videoId = currentVideoId ?: return false
        val fallback = currentFallbackUrl ?: return false
        if (retries >= 2 || usingFallback) return false
        retries += 1
        Log.i(TAG, "Stream broke at ${positionMs}ms (try $retries), getting a fresh one for $videoId")
        streamGeneration = -1
        player?.stop()
        listener?.onStateChanged("buffering")
        resolveAndStart(generation, videoId, fallback, positionMs, skipOriginal = retries >= 2)
        return true
    }

    // ---- Queue: the phone's own copy, so songs keep coming with the screen off ----

    /** The web app sends its queue here whenever it changes. */
    fun setQueue(
        items: List<QueueItem>,
        index: Int,
        repeat: String,
        autoAdvance: Boolean,
        stopAfterCurrent: Boolean,
        version: Int,
        base: String?,
    ) {
        queue.replace(items, index)
        queue.repeat = repeat
        queue.autoAdvance = autoAdvance
        queue.stopAfterCurrent = stopAfterCurrent
        queue.version = version
        if (!base.isNullOrBlank()) baseUrl = base.trimEnd('/')
        prefetchNext()
    }

    /** Index, song and version the phone is on, so the web app can catch up after sleeping. */
    fun queueState(): Triple<Int, String?, Int> = Triple(queue.index, queue.current()?.videoId, queue.version)

    private fun ownsQueue() = queue.autoAdvance && queue.items.isNotEmpty()

    private fun onSongEnded() {
        when {
            // Sleep timer, group-session follower or no queue: the web app decides.
            queue.stopAfterCurrent || !ownsQueue() -> listener?.onStateChanged("ended")
            queue.repeat == "one" -> { player?.seekTo(0); player?.play() }
            else -> advance()
        }
    }

    /** A song can't play even after retries: skip it here instead of waiting for the web page. */
    private fun songFailed(message: String) {
        if (!ownsQueue()) {
            listener?.onError(message)
            return
        }
        skipsInARow += 1
        if (skipsInARow >= MAX_SKIPS_IN_A_ROW) {
            skipsInARow = 0
            report("gave_up", message)
            player?.pause()
            listener?.onGaveUp()
            return
        }
        report("skipped", message)
        listener?.onSkipped(currentTitle ?: "that song")
        advance()
    }

    fun skipToNext() {
        if (!ownsQueue()) return
        advance()
    }

    fun skipToPrevious() {
        if (!ownsQueue()) return
        val prev = queue.prevIndex(player?.currentPosition ?: 0L)
        if (prev == null) {
            player?.seekTo(0)
            updatePlaybackState()
        } else {
            playIndex(prev)
        }
    }

    /** Moves to the next song; fetches more songs first if the queue ran out. */
    private fun advance() {
        val next = queue.nextIndex()
        if (next != null) {
            playIndex(next)
            if (queue.needsMore()) extendQueue(null)
            return
        }
        extendQueue {
            val after = queue.nextIndex()
            if (after != null) playIndex(after)
            else listener?.onStateChanged("ended")
        }
    }

    private fun playIndex(index: Int) {
        val item = queue.items.getOrNull(index) ?: return
        queue.index = index
        load(
            streamUrlFor(item.videoId),
            item.title,
            item.artist,
            item.album,
            item.artworkUrl,
            item.durationSeconds,
        )
        player?.playWhenReady = true
        listener?.onTrackChanged(index, item.videoId, queue.version)
    }

    private fun streamUrlFor(videoId: String): String =
        "${baseUrl ?: ""}/api/stream/$videoId"

    /** Gets "more like this" songs from the site's radio, like the web app does. */
    private fun extendQueue(then: (() -> Unit)?) {
        val base = baseUrl
        val seed = queue.items.lastOrNull()
        if (base == null || seed == null || extending) {
            then?.invoke()
            return
        }
        extending = true
        thread(name = "radio") {
            val added: List<QueueItem> = try {
                val req = Request.Builder().url("$base/api/radio/${seed.videoId}").build()
                http.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) emptyList<QueueItem>() else parseTracks(resp.body?.string())
                }
            } catch (e: Exception) {
                Log.w(TAG, "Radio failed", e)
                emptyList<QueueItem>()
            }
            mainHandler.post {
                extending = false
                val fresh = queue.append(added)
                if (fresh.isNotEmpty()) {
                    listener?.onQueueExtended(JSONArray(fresh.mapNotNull { item -> item.raw?.let { raw -> JSONObject(raw) } }).toString())
                } else if (then != null) {
                    report("queue_ran_out", "radio gave no new songs", seed.videoId, seed.title)
                }
                then?.invoke()
            }
        }
    }

    private fun parseTracks(body: String?): List<QueueItem> {
        if (body.isNullOrBlank() || body == "null") return emptyList()
        val tracks = JSONObject(body).optJSONArray("tracks") ?: return emptyList()
        return (0 until tracks.length()).mapNotNull { i -> tracks.optJSONObject(i)?.let { itemFromJson(it) } }
    }

    /** Finds the next song's stream link while this one plays, so the switch is instant. */
    private fun prefetchNext() {
        val next = queue.upcoming() ?: return
        val id = next.videoId
        val have = prefetched[id]
        if (have != null && System.currentTimeMillis() - have.second < PREFETCH_MAX_AGE_MS) return
        if (!prefetching.add(id)) return
        thread(name = "prefetch-$id") {
            try {
                YouTubeAudioResolver.resolve(id)?.let { prefetched[id] = it to System.currentTimeMillis() }
            } finally {
                prefetching.remove(id)
            }
        }
    }

    /**
     * Sends a playback problem to the site (/api/telemetry), so problems show up in the
     * database before anyone has to report them. Never blocks playback; failures are ignored.
     */
    private fun report(kind: String, detail: String?, videoId: String? = currentVideoId, title: String? = currentTitle) {
        val base = baseUrl ?: return
        val version = try {
            packageManager.getPackageInfo(packageName, 0).versionName
        } catch (_: Exception) { null }
        val body = JSONObject()
            .put("kind", kind)
            .put("videoId", videoId ?: JSONObject.NULL)
            .put("title", title ?: JSONObject.NULL)
            .put("detail", detail?.take(500) ?: JSONObject.NULL)
            .put("appVersion", version ?: JSONObject.NULL)
            .put("platform", "android")
            .toString()
        thread(name = "report") {
            try {
                val req = Request.Builder()
                    .url("$base/api/telemetry")
                    .post(body.toRequestBody("application/json".toMediaType()))
                    .build()
                http.newCall(req).execute().close()
            } catch (_: Exception) { }
        }
    }

    private fun startStream(generation: Int, url: String, userAgent: String, startAtMs: Long) {
        streamGeneration = generation
        httpFactory.setUserAgent(userAgent)
        player?.setMediaItem(MediaItem.fromUri(Uri.parse(url)), startAtMs)
        player?.prepare()
    }

    fun play() { player?.play(); mediaSession?.isActive = true; updatePlaybackState() }
    fun pause() { player?.pause(); updatePlaybackState() }
    fun seek(seconds: Double) { player?.seekTo((seconds * 1000).toLong()); updatePlaybackState() }
    fun setVolume(v: Int) { player?.volume = (v.coerceIn(0, 100) / 100f) }

    fun currentTime(): Double = (player?.currentPosition ?: 0L).toDouble() / 1000.0
    fun duration(): Double = (player?.duration?.takeIf { it > 0 } ?: 0L).toDouble() / 1000.0

    private fun updatePlaybackState() {
        val p = player ?: return
        val state = if (p.isPlaying) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED
        val pb = PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY or
                PlaybackStateCompat.ACTION_PAUSE or
                PlaybackStateCompat.ACTION_PLAY_PAUSE or
                PlaybackStateCompat.ACTION_SEEK_TO or
                PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                PlaybackStateCompat.ACTION_STOP
            )
            .setState(state, p.currentPosition, 1.0f)
            .build()
        mediaSession?.setPlaybackState(pb)
    }

    /** Sends the current song's details to the lock screen and notification together. */
    private fun publishMetadata() {
        val dur = player?.duration?.takeIf { it > 0 } ?: 0L
        val meta = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle ?: "")
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist ?: "")
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, currentAlbum ?: "")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, dur)
        currentArtwork?.let { meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it) }
        mediaSession?.setMetadata(meta.build())
        refreshNotification()
    }

    /** Downloads the cover off the main thread; drops it if another song started meanwhile. */
    private fun loadArtwork(generation: Int, artworkUrl: String?) {
        if (artworkUrl.isNullOrBlank()) return
        thread(name = "artwork") {
            val bmp: Bitmap = (try {
                URL(artworkUrl).openStream().use { BitmapFactory.decodeStream(it) }
            } catch (_: Exception) { null }) ?: return@thread
            mainHandler.post {
                if (generation != loadGeneration) return@post
                currentArtwork = bmp
                publishMetadata()
            }
        }
    }

    private fun refreshNotification() {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID, buildNotification())
        } catch (e: Exception) {
            Log.w(TAG, "Could not update notification", e)
        }
    }

    private fun buildNotification(
        title: String = currentTitle?.takeIf { it.isNotBlank() } ?: "Lunaris",
        text: String = currentArtist ?: "",
    ): Notification {
        val channelId = "lunaris_audio"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(channelId) == null) {
                nm.createNotificationChannel(NotificationChannel(channelId, "Lunaris playback", NotificationManager.IMPORTANCE_LOW))
            }
        }
        val launch = packageManager.getLaunchIntentForPackage(packageName) ?: Intent()
        val pi = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Builder(this, channelId)
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentIntent(pi)
            .setLargeIcon(currentArtwork)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setStyle(androidx.media.app.NotificationCompat.MediaStyle().setMediaSession(mediaSession?.sessionToken))
            .build()
    }

    override fun onDestroy() {
        try { lookupWakeLock?.let { if (it.isHeld) it.release() } } catch (_: Exception) { }
        player?.release()
        mediaSession?.release()
        super.onDestroy()
    }

    companion object {
        const val NOTIF_ID = 1001
        private const val MAX_SKIPS_IN_A_ROW = 5
        private const val PREFETCH_MAX_AGE_MS = 90 * 60 * 1000L

        /** Reads a track the way the web app sends it (lib/music.ts Track). */
        fun itemFromJson(o: JSONObject): QueueItem? {
            val id = o.optString("videoId").takeIf { it.isNotBlank() } ?: return null
            val artists = o.optJSONArray("artists")
            val artist = if (artists == null) o.optString("artist").takeIf { it.isNotBlank() } else
                (0 until artists.length())
                    .mapNotNull { artists.optJSONObject(it)?.optString("name")?.takeIf { n -> n.isNotBlank() && n != "null" } }
                    .joinToString(", ")
                    .takeIf { it.isNotBlank() }
            val thumbs = o.optJSONArray("thumbnails")
            val artwork = if (thumbs != null && thumbs.length() > 0) {
                thumbs.optJSONObject(thumbs.length() - 1)?.optString("url")
            } else o.optString("artworkUrl").takeIf { it.isNotBlank() }
            val album = o.optJSONObject("album")?.optString("name")?.takeIf { it.isNotBlank() && it != "null" }
                ?: o.optString("albumName").takeIf { it.isNotBlank() }
            val dur = o.optDouble("durationSeconds", Double.NaN).takeIf { !it.isNaN() && it > 0 }
            return QueueItem(
                videoId = id,
                title = o.optString("title").takeIf { it.isNotBlank() && it != "null" },
                artist = artist,
                album = album,
                artworkUrl = artwork?.takeIf { it.isNotBlank() },
                durationSeconds = dur,
                raw = o.toString(),
            )
        }
        private const val TAG = "AudioPlaybackService"
    }
}
