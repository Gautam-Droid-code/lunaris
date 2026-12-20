package com.lunaris.app.audio

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.MediaFormat
import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper
import org.schabi.newpipe.extractor.stream.DeliveryMethod
import org.schabi.newpipe.extractor.stream.StreamInfo
import java.util.concurrent.TimeUnit

/**
 * Finds a song's audio stream URL on the phone itself, using NewPipeExtractor.
 *
 * YouTube blocks data-center servers (like Vercel's) with "Sign in to confirm you're not a bot",
 * but requests from a phone's own connection go through. ExoPlayer then streams straight from
 * YouTube, so the music service on Vercel isn't involved in playback at all.
 */
object YouTubeAudioResolver {
    private const val TAG = "YouTubeAudioResolver"

    // Desktop browser UA, same as NewPipe uses for extraction requests.
    const val BROWSER_USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0"

    data class Resolved(val url: String, val userAgent: String)

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    @Volatile private var initialised = false

    private fun ensureInit() {
        if (initialised) return
        synchronized(this) {
            if (initialised) return
            NewPipe.init(OkHttpDownloader(client))
            initialised = true
        }
    }

    /** Pulls the video id out of `.../api/stream/<id>` or returns the input if it already is one. */
    fun videoIdFrom(urlOrId: String): String? {
        val marker = "/api/stream/"
        val idx = urlOrId.indexOf(marker)
        val raw = if (idx >= 0) urlOrId.substring(idx + marker.length) else urlOrId
        val id = raw.substringBefore('?').substringBefore('/').trim()
        return if (id.matches(Regex("[A-Za-z0-9_-]{11}"))) id else null
    }

    /** Blocking network call: never run it on the main thread. Returns null if nothing playable. */
    fun resolve(videoId: String): Resolved? {
        return try {
            ensureInit()
            val info = StreamInfo.getInfo(
                ServiceList.YouTube,
                "https://www.youtube.com/watch?v=$videoId",
            )
            val best = info.audioStreams
                .filter { it.isUrl && it.deliveryMethod == DeliveryMethod.PROGRESSIVE_HTTP }
                .sortedWith(
                    compareByDescending<org.schabi.newpipe.extractor.stream.AudioStream> {
                        it.averageBitrate
                    }.thenByDescending { it.format == MediaFormat.M4A },
                )
                .firstOrNull()
                ?: return null
            val url = best.content
            val ua = if (YoutubeParsingHelper.isVisionOsStreamingUrl(url)) {
                YoutubeParsingHelper.getVisionOsUserAgent(null)
            } else {
                BROWSER_USER_AGENT
            }
            Resolved(url, ua)
        } catch (e: Exception) {
            Log.e(TAG, "Could not resolve audio for $videoId", e)
            null
        }
    }

    private class OkHttpDownloader(private val client: OkHttpClient) : Downloader() {
        override fun execute(request: Request): Response {
            val body = request.dataToSend()?.toRequestBody()
            val builder = okhttp3.Request.Builder()
                .method(request.httpMethod(), body)
                .url(request.url())
                .header("User-Agent", BROWSER_USER_AGENT)
            request.headers().forEach { (name, values) ->
                builder.removeHeader(name)
                values.forEach { builder.addHeader(name, it) }
            }
            client.newCall(builder.build()).execute().use { resp ->
                if (resp.code == 429) {
                    throw ReCaptchaException("reCaptcha Challenge requested", request.url())
                }
                return Response(
                    resp.code,
                    resp.message,
                    resp.headers.toMultimap(),
                    resp.body?.string(),
                    resp.request.url.toString(),
                )
            }
        }
    }
}
