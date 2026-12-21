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
import java.net.URL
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

    interface PlaybackListener {
        fun onStateChanged(state: String)
        fun onTimeChanged(seconds: Double)
        fun onDurationChanged(seconds: Double)
        fun onError(message: String)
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
                        }
                        Player.STATE_BUFFERING -> listener?.onStateChanged("buffering")
                        Player.STATE_ENDED -> {
                            // A stream that stops well before the song's end was cut off by
                            // YouTube or the network: pick it up again instead of skipping.
                            val dur = duration
                            val pos = currentPosition
                            if (dur > 0 && pos < dur - 5_000 && retryStream(pos)) return
                            listener?.onStateChanged("ended")
                        }
                        Player.STATE_IDLE -> {}
                    }
                }
                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    if (streamGeneration != loadGeneration) return
                    listener?.onStateChanged(if (isPlaying) "playing" else "paused")
                    updatePlaybackState()
                }
                override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                    if (streamGeneration != loadGeneration) return
                    Log.w(TAG, "Playback error, code ${error.errorCode}", error)
                    // Stream links expire and phones drop network; get a fresh link and carry on
                    // from the same spot once before telling the app the song can't play.
                    if (retryStream(currentPosition)) return
                    listener?.onError(error.message ?: "playback error")
                }
            })
        }
        mediaSession = MediaSessionCompat(this, "Lunaris").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() { player?.play(); updatePlaybackState() }
                override fun onPause() { player?.pause(); updatePlaybackState() }
                override fun onSkipToNext() { listener?.onStateChanged("next") }
                override fun onSkipToPrevious() { listener?.onStateChanged("prev") }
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
        thread(name = "resolve-$videoId") {
            // Find the audio on the phone itself; YouTube blocks the Vercel server as a bot.
            // A failed lookup is often a hiccup, so try twice. If this upload really won't play,
            // look for another upload of the same song before giving up on it.
            val resolved = (if (skipOriginal) null else {
                YouTubeAudioResolver.resolve(videoId)
                    ?: run { Thread.sleep(700); YouTubeAudioResolver.resolve(videoId) }
            }) ?: run {
                if (generation != loadGeneration) null
                else YouTubeAudioResolver.resolveAlternative(title, artist, duration, videoId)
            }
            mainHandler.post {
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
        player?.release()
        mediaSession?.release()
        super.onDestroy()
    }

    companion object {
        const val NOTIF_ID = 1001
        private const val TAG = "AudioPlaybackService"
    }
}
