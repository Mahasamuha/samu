package com.mahasamuha.assistant.net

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
