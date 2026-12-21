package com.lunaris.app.audio

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.IBinder
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Bridges the web player to AudioPlaybackService.
 *
 * Two rules keep the app from crashing:
 *  1. The foreground service is NOT started when the app opens. It is started lazily on the
 *     first load() (i.e. when the user presses play, so the app is in the foreground).
 *  2. ExoPlayer must only be touched from the main thread. Capacitor runs @PluginMethods on a
 *     background thread, so every service call is posted to the main thread.
 */
@CapacitorPlugin(name = "CapacitorAudioPlayer")
class CapacitorAudioPlayerPlugin : Plugin(), AudioPlaybackService.PlaybackListener {

    private var service: AudioPlaybackService? = null
    private var bound = false
    private var binding = false

    // A load() that arrived before the service connected; applied in onServiceConnected.
    private var pending: PendingLoad? = null

    private data class PendingLoad(
        val url: String,
        val title: String?,
        val artist: String?,
        val album: String?,
        val artworkUrl: String?,
        val durationSeconds: Double?,
    )

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val s = (binder as AudioPlaybackService.LocalBinder).getService()
            service = s
            bound = true
            binding = false
            s.setListener(this@CapacitorAudioPlayerPlugin)
            pending?.let {
                pending = null
                s.load(it.url, it.title, it.artist, it.album, it.artworkUrl, it.durationSeconds)
                s.play()
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            bound = false
            binding = false
        }
    }

    /** Must run on the main thread. */
    private fun ensureServiceStarted() {
        if (bound || binding) return
        try {
            val intent = Intent(context, AudioPlaybackService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
            binding = context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        } catch (e: Exception) {
            Log.e(TAG, "Could not start playback service", e)
            binding = false
        }
    }

    private fun onMain(block: () -> Unit) {
        bridge.executeOnMainThread {
            try {
                block()
            } catch (e: Exception) {
                Log.e(TAG, "Audio call failed", e)
            }
        }
    }

    @PluginMethod
    fun load(call: PluginCall) {
        val url = call.getString("url") ?: run { call.reject("url required"); return }
        val title = call.getString("title")
        val artist = call.getString("artist")
        val album = call.getString("album")
        val artworkUrl = call.getString("artworkUrl")
        val durationSeconds = call.getDouble("durationSeconds")?.takeIf { it > 0 }
        onMain {
            val s = service
            if (s == null) {
                pending = PendingLoad(url, title, artist, album, artworkUrl, durationSeconds)
                ensureServiceStarted()
            } else {
                s.load(url, title, artist, album, artworkUrl, durationSeconds)
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun play(call: PluginCall) {
        onMain { service?.play() }
        call.resolve()
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        onMain { service?.pause() }
        call.resolve()
    }

    @PluginMethod
    fun seek(call: PluginCall) {
        val seconds = call.getDouble("seconds") ?: 0.0
        onMain { service?.seek(seconds) }
        call.resolve()
    }

    @PluginMethod
    fun setVolume(call: PluginCall) {
        val v = call.getInt("volume") ?: 100
        onMain { service?.setVolume(v) }
        call.resolve()
    }

    @PluginMethod
    fun getCurrentTime(call: PluginCall) {
        bridge.executeOnMainThread {
            val r = JSObject()
            r.put("value", try { service?.currentTime() ?: 0.0 } catch (_: Exception) { 0.0 })
            call.resolve(r)
        }
    }

    @PluginMethod
    fun getDuration(call: PluginCall) {
        bridge.executeOnMainThread {
            val r = JSObject()
            r.put("value", try { service?.duration() ?: 0.0 } catch (_: Exception) { 0.0 })
            call.resolve(r)
        }
    }

    override fun onStateChanged(state: String) {
        val data = JSObject()
        data.put("state", state)
        notifyListeners("state", data)
        if (state == "next") notifyListeners("next", JSObject())
        if (state == "prev") notifyListeners("prev", JSObject())
    }

    override fun onTimeChanged(seconds: Double) {
        val data = JSObject()
        data.put("value", seconds)
        notifyListeners("time", data)
    }

    override fun onDurationChanged(seconds: Double) {
        val data = JSObject()
        data.put("value", seconds)
        notifyListeners("duration", data)
    }

    override fun onError(message: String) {
        val data = JSObject()
        data.put("message", message)
        notifyListeners("error", data)
    }

    override fun handleOnDestroy() {
        if (bound || binding) {
            try { context.unbindService(connection) } catch (_: Exception) {}
        }
        bound = false
        binding = false
        super.handleOnDestroy()
    }

    companion object {
        private const val TAG = "CapacitorAudioPlayer"
    }
}
