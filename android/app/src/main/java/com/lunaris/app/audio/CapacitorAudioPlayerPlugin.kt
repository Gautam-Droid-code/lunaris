package com.lunaris.app.audio

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONArray
import org.json.JSONObject

/**
 * Thin MediaController client. The playback session owns the queue; this plugin forwards commands
 * from JS and mirrors native state back. It connects lazily on the first call, never in load().
 */
@UnstableApi
@CapacitorPlugin(name = "CapacitorAudioPlayer")
class CapacitorAudioPlayerPlugin : Plugin() {

    private class PendingAction(val call: PluginCall?, val action: (MediaController) -> Unit)

    private val mainHandler = Handler(Looper.getMainLooper())
    private var controller: MediaController? = null
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private val pending = mutableListOf<PendingAction>()

    private var ticker: Runnable? = null
    private var lastQueueSignature = ""

    private val controllerListener = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            emitTrack(mediaItem)
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            emitState()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            emitState()
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            emitState()
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            emitQueueIfChanged()
            emitState()
        }

        override fun onPlayerError(error: PlaybackException) {
            val data = JSObject()
            data.put("message", error.message ?: "playback error")
            data.put("videoId", controller?.currentMediaItem?.let { PlaybackMediaItems.videoIdOf(it) } ?: "")
            notifyListeners("error", data, false)
        }
    }

    // ---------------------------------------------------------------- commands

    @PluginMethod
    fun setQueue(call: PluginCall) {
        val apiBase = call.getString("apiBase").orEmpty().ifBlank { persistedApiBase().orEmpty() }
        persistApiBase(apiBase)
        val tracks = tracksFrom(call)
        if (tracks.isEmpty()) {
            call.reject("tracks required")
            return
        }
        val startIndex = (call.getInt("startIndex") ?: 0)
        val startPositionMs = (call.getDouble("startPositionMs") ?: 0.0).toLong()

        ensureNotificationPermission()
        run(call) { c ->
            val items = tracks.map { PlaybackMediaItems.build(it, apiBase) }
            c.setMediaItems(items, startIndex.coerceIn(0, items.size - 1), startPositionMs.coerceAtLeast(0))
            c.prepare()
            c.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun appendTracks(call: PluginCall) {
        val apiBase = call.getString("apiBase").orEmpty().ifBlank { persistedApiBase().orEmpty() }
        persistApiBase(apiBase)
        val items = tracksFrom(call).map { PlaybackMediaItems.build(it, apiBase) }
        if (items.isEmpty()) {
            call.resolve()
            return
        }
        run(call) { c ->
            c.addMediaItems(items)
            call.resolve()
        }
    }

    @PluginMethod
    fun replaceUpcoming(call: PluginCall) {
        val apiBase = call.getString("apiBase").orEmpty().ifBlank { persistedApiBase().orEmpty() }
        persistApiBase(apiBase)
        val items = tracksFrom(call).map { PlaybackMediaItems.build(it, apiBase) }
        run(call) { c ->
            if (c.mediaItemCount == 0) {
                if (items.isNotEmpty()) c.setMediaItems(items, 0, 0)
            } else {
                val from = c.currentMediaItemIndex + 1
                c.replaceMediaItems(from.coerceAtLeast(0), c.mediaItemCount, items)
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun skipTo(call: PluginCall) {
        val index = call.getInt("index") ?: 0
        run(call) { c ->
            c.seekToDefaultPosition(index.coerceIn(0, (c.mediaItemCount - 1).coerceAtLeast(0)))
            c.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun play(call: PluginCall) {
        ensureNotificationPermission()
        run(call) { c ->
            c.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        run(call) { c ->
            c.pause()
            call.resolve()
        }
    }

    @PluginMethod
    fun next(call: PluginCall) {
        run(call) { c ->
            c.seekToNextMediaItem()
            c.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun previous(call: PluginCall) {
        run(call) { c ->
            c.seekToPrevious()
            call.resolve()
        }
    }

    @PluginMethod
    fun seek(call: PluginCall) {
        // `positionMs` is the current API; `seconds` keeps older JS builds working.
        val positionMs = call.getDouble("positionMs")?.toLong()
            ?: ((call.getDouble("seconds") ?: 0.0) * 1000).toLong()
        run(call) { c ->
            c.seekTo(positionMs.coerceAtLeast(0))
            call.resolve()
        }
    }

    @PluginMethod
    fun setRepeat(call: PluginCall) {
        val mode = call.getString("mode") ?: "off"
        run(call) { c ->
            c.repeatMode = when (mode) {
                "all" -> Player.REPEAT_MODE_ALL
                "one" -> Player.REPEAT_MODE_ONE
                else -> Player.REPEAT_MODE_OFF
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun setVolume(call: PluginCall) {
        val volume = call.getInt("volume") ?: 100
        run(call) { c ->
            c.volume = volume.coerceIn(0, 100) / 100f
            call.resolve()
        }
    }

    /** Legacy single-track entry point. The queue API is used by current JS. */
    @PluginMethod
    fun load(call: PluginCall) {
        val url = call.getString("url") ?: run {
            call.reject("url required")
            return
        }
        val title = call.getString("title").orEmpty()
        val artist = call.getString("artist").orEmpty()
        val album = call.getString("album").orEmpty()
        val artworkUrl = call.getString("artworkUrl").orEmpty()

        val videoId = url.substringAfterLast('/').substringBefore('?')
        val origin = url.substringBefore("/api/stream/").ifBlank { persistedApiBase().orEmpty() }
        if (origin.startsWith("http")) persistApiBase(origin)

        val track = JSONObject().apply {
            put("videoId", videoId)
            put("title", title)
            put("artists", JSONArray().apply {
                if (artist.isNotBlank()) put(JSONObject().put("name", artist))
            })
            if (album.isNotBlank()) put("album", JSONObject().put("name", album))
            if (artworkUrl.isNotBlank()) {
                put(
                    "thumbnails",
                    JSONArray().put(
                        JSONObject().put("url", artworkUrl).put("width", 0).put("height", 0),
                    ),
                )
            }
        }

        ensureNotificationPermission()
        run(call) { c ->
            val item = PlaybackMediaItems.build(track, origin.ifBlank { "https://lunaris-droid-nerds.vercel.app" })
            c.setMediaItem(item)
            c.prepare()
            c.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        run(call) { c ->
            call.resolve(buildState(c))
        }
    }

    /** Legacy helpers still used by older web code. */
    @PluginMethod
    fun getCurrentTime(call: PluginCall) {
        run(call) { c ->
            call.resolve(JSObject().put("value", positionOf(c) / 1000.0))
        }
    }

    @PluginMethod
    fun getDuration(call: PluginCall) {
        run(call) { c ->
            call.resolve(JSObject().put("value", durationOf(c) / 1000.0))
        }
    }

    @PluginMethod
    fun openBatterySettings(call: PluginCall) {
        try {
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        } catch (_: Exception) {
            try {
                val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(fallback)
            } catch (_: Exception) {
                // Nothing else we can do; the user can still open battery settings manually.
            }
        }
        call.resolve()
    }

    // ---------------------------------------------------------------- plumbing

    private fun run(call: PluginCall, action: (MediaController) -> Unit) {
        mainHandler.post {
            val c = controller
            if (c != null) {
                try {
                    action(c)
                } catch (e: Exception) {
                    call.reject(e.message ?: "playback command failed")
                }
            } else {
                pending.add(PendingAction(call, action))
                ensureConnected()
            }
        }
    }

    private fun ensureConnected() {
        if (controller != null || controllerFuture != null) return
        val ctx: Context = context
        val token = SessionToken(ctx, ComponentName(ctx, LunarisPlaybackService::class.java))
        val future = MediaController.Builder(ctx, token).buildAsync()
        controllerFuture = future

        future.addListener({
            try {
                val c = future.get()
                controller = c
                c.addListener(controllerListener)
                lastQueueSignature = queueSignature(c)
                startTicker()
                val actions = pending.toList()
                pending.clear()
                actions.forEach { p ->
                    try {
                        p.action(c)
                    } catch (e: Exception) {
                        p.call?.reject(e.message ?: "playback command failed")
                    }
                }
            } catch (e: Exception) {
                controllerFuture = null
                val actions = pending.toList()
                pending.clear()
                actions.forEach { it.call?.reject(e.message ?: "could not connect to playback service") }
            }
        }, ContextCompat.getMainExecutor(ctx))

        mainHandler.postDelayed({
            if (controller == null) {
                val actions = pending.toList()
                pending.clear()
                actions.forEach { it.call?.reject("playback service did not connect") }
                controllerFuture?.let { MediaController.releaseFuture(it) }
                controllerFuture = null
            }
        }, CONNECT_TIMEOUT_MS)
    }

    private fun buildState(c: MediaController): JSObject {
        val tracks = JSArray()
        for (i in 0 until c.mediaItemCount) {
            PlaybackMediaItems.trackOf(c.getMediaItemAt(i))?.let { tracks.put(it) }
        }
        return JSObject().apply {
            put("isPlaying", c.isPlaying)
            put("playWhenReady", c.playWhenReady)
            put("index", c.currentMediaItemIndex)
            put("positionMs", positionOf(c))
            put("durationMs", durationOf(c))
            put("repeat", repeatName(c.repeatMode))
            put("tracks", tracks)
            put("apiBase", persistedApiBase().orEmpty())
        }
    }

    private fun emitState() {
        val c = controller ?: return
        val data = JSObject()
        data.put("isPlaying", c.isPlaying)
        data.put("playWhenReady", c.playWhenReady)
        data.put("positionMs", positionOf(c))
        data.put("durationMs", durationOf(c))
        data.put("index", c.currentMediaItemIndex)
        data.put("repeat", repeatName(c.repeatMode))
        notifyListeners("state", data, false)
    }

    private fun emitTrack(mediaItem: MediaItem?) {
        val c = controller ?: return
        val item = mediaItem ?: c.currentMediaItem
        val data = JSObject()
        data.put("index", c.currentMediaItemIndex)
        data.put("videoId", item?.let { PlaybackMediaItems.videoIdOf(it) } ?: "")
        notifyListeners("track", data, false)
    }

    private fun emitQueueIfChanged() {
        val c = controller ?: return
        val signature = queueSignature(c)
        if (signature == lastQueueSignature) return
        lastQueueSignature = signature
        if (c.mediaItemCount == 0) return

        val tracks = JSArray()
        for (i in 0 until c.mediaItemCount) {
            PlaybackMediaItems.trackOf(c.getMediaItemAt(i))?.let { tracks.put(it) }
        }
        notifyListeners("queue", JSObject().put("tracks", tracks), false)
    }

    private fun startTicker() {
        if (ticker != null) return
        val runnable = object : Runnable {
            override fun run() {
                val c = controller
                if (c != null && c.isPlaying && hasListeners("state")) emitState()
                mainHandler.postDelayed(this, STATE_TICK_MS)
            }
        }
        ticker = runnable
        mainHandler.postDelayed(runnable, STATE_TICK_MS)
    }

    private fun stopTicker() {
        ticker?.let { mainHandler.removeCallbacks(it) }
        ticker = null
    }

    private fun queueSignature(c: MediaController): String {
        val ids = StringBuilder()
        for (i in 0 until c.mediaItemCount) ids.append(c.getMediaItemAt(i).mediaId).append('|')
        return "${c.mediaItemCount}:$ids"
    }

    private fun positionOf(c: MediaController): Long = c.currentPosition.coerceAtLeast(0)

    private fun durationOf(c: MediaController): Long {
        val duration = c.duration
        return if (duration == C.TIME_UNSET || duration < 0) 0 else duration
    }

    private fun repeatName(mode: Int): String = when (mode) {
        Player.REPEAT_MODE_ALL -> "all"
        Player.REPEAT_MODE_ONE -> "one"
        else -> "off"
    }

    private fun tracksFrom(call: PluginCall): List<JSONObject> {
        val array = call.getArray("tracks") ?: return emptyList()
        return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
    }

    private fun persistApiBase(apiBase: String) {
        if (apiBase.isBlank()) return
        context.getSharedPreferences(LunarisPlaybackService.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(LunarisPlaybackService.KEY_API_BASE, apiBase)
            .apply()
    }

    private fun persistedApiBase(): String? =
        context.getSharedPreferences(LunarisPlaybackService.PREFS, Context.MODE_PRIVATE)
            .getString(LunarisPlaybackService.KEY_API_BASE, null)
            ?.takeIf { it.isNotBlank() }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val act = activity ?: return
        act.runOnUiThread {
            if (!act.isFinishing) {
                ActivityCompat.requestPermissions(
                    act,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    NOTIFICATION_REQUEST_CODE,
                )
            }
        }
    }

    override fun handleOnDestroy() {
        stopTicker()
        val c = controller
        if (c != null) {
            c.removeListener(controllerListener)
            c.release()
            controller = null
        } else {
            controllerFuture?.let { MediaController.releaseFuture(it) }
        }
        controllerFuture = null
        pending.clear()
        super.handleOnDestroy()
    }

    companion object {
        private const val STATE_TICK_MS = 500L
        private const val CONNECT_TIMEOUT_MS = 8_000L
        private const val NOTIFICATION_REQUEST_CODE = 7311
    }
}
