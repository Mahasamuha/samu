package com.mahasamuha.assistant.net

import android.net.Uri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

private const val CONNECT_TIMEOUT_MS = 5_000

/**
 * A configured, unconnected connection to [url]. Nothing is sent until the caller reads the status or writes a
 * body, so this is safe to call from any thread.
 *
 * Redirects are never followed: the gateway doesn't redirect, and following one would send [bearerToken] to
 * whatever host answered. A redirect surfaces as its 3xx status for the caller to reject.
 *
 * @param method An HTTP method, e.g. GET, POST, PUT or DELETE.
 * @param bearerToken Sent as `authorization: Bearer ...`; null for an unauthenticated call.
 * @param headers Extra request headers, set after the defaults.
 */
internal fun openConnection(
    url: String,
    method: String,
    readTimeoutMs: Int,
    bearerToken: String? = null,
    headers: Map<String, String> = emptyMap(),
): HttpURLConnection {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.requestMethod = method
    connection.connectTimeout = CONNECT_TIMEOUT_MS
    connection.readTimeout = readTimeoutMs
    connection.instanceFollowRedirects = false // the gateway never redirects; don't send the token elsewhere
    if (bearerToken != null) connection.setRequestProperty("authorization", "Bearer $bearerToken")
    headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
    return connection
}

/** Sends [body] as the JSON request body. Connects, so call it off the main thread. */
internal fun HttpURLConnection.writeJson(body: JSONObject) {
    doOutput = true
    setRequestProperty("content-type", "application/json")
    outputStream.use { it.write(body.toString().toByteArray()) }
}

/** Runs [block] on this connection and disconnects afterwards, however it ends. */
internal inline fun <T> HttpURLConnection.disconnectingAfter(block: (HttpURLConnection) -> T): T =
    try {
        block(this)
    } finally {
        disconnect()
    }

/**
 * Runs [exchange] on the IO dispatcher. A blocked read ignores coroutine cancellation, so a caller's
 * timeout (e.g. a tool call) would otherwise wait for the full read timeout; on
 * cancellation this disconnects [connection], which ends the read at once.
 */
internal suspend fun <T> disconnectingOnCancel(
    connection: HttpURLConnection,
    exchange: () -> T,
): T =
    coroutineScope {
        val call = async(Dispatchers.IO) { exchange() }
        try {
            call.await()
        } catch (e: CancellationException) {
            connection.disconnect()
            throw e
        }
    }

/** The base URL requests go to. v1 uses the first gateway; the list leaves room for a fallback. */
internal fun gatewayBase(gateways: () -> List<Uri>): String = gateways().first().toString()

/** A finished non-streaming exchange. [text] holds at most the requested number of bytes; [truncated] says there was more. */
internal class HttpReply(
    val status: Int,
    val text: String,
    val truncated: Boolean,
) {
    val ok get() = status in 200..299
}

/**
 * One non-streaming JSON exchange: sends [body] (if any), reads the status and a body capped at [maxBytes]
 * (the error body on a non-2xx status), and always disconnects, at once on cancellation. Throws
 * [java.io.IOException] when the server can't be reached. The caller maps the status; never log [HttpReply.text].
 */
internal suspend fun callJson(
    method: String,
    url: String,
    bearerToken: String,
    body: JSONObject?,
    maxBytes: Int,
    readTimeoutMs: Int,
    headers: Map<String, String> = emptyMap(),
): HttpReply {
    val connection = openConnection(url, method, readTimeoutMs, bearerToken, headers)
    return disconnectingOnCancel(connection) {
        connection.disconnectingAfter { c ->
            body?.let(c::writeJson)
            val status = c.responseCode
            val stream = if (status in 200..299) c.inputStream else c.errorStream
            val bytes = stream?.use { it.readNBytes(maxBytes + 1) } ?: ByteArray(0)
            val kept = minOf(bytes.size, maxBytes)
            HttpReply(status, String(bytes, 0, kept, Charsets.UTF_8), truncated = bytes.size > maxBytes)
        }
    }
}
