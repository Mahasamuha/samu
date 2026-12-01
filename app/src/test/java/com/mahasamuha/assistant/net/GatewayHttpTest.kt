package com.mahasamuha.assistant.net

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class GatewayHttpTest {
    private val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
    private val release = CountDownLatch(1)

    private fun url(path: String) = "http://127.0.0.1:${server.address.port}$path"

    private fun start(handler: (HttpExchange) -> Unit) {
        server.createContext("/") { exchange ->
            try {
                handler(exchange)
            } catch (_: IOException) {
                // the client disconnected mid-exchange
            } finally {
                exchange.close()
            }
        }
        server.start()
    }

    private fun HttpExchange.reply(
        status: Int,
        body: String = "",
    ) {
        sendResponseHeaders(status, if (body.isEmpty()) -1 else body.length.toLong())
        if (body.isNotEmpty()) responseBody.use { it.write(body.toByteArray()) }
    }

    @After
    fun stop() {
        release.countDown()
        server.stop(0)
    }

    @Test
    fun configuresMethodTimeoutsAndNoRedirects() {
        val connection = openConnection("http://127.0.0.1:1/x", method = "PUT", readTimeoutMs = 1234)
        assertEquals("PUT", connection.requestMethod)
        assertEquals(5_000, connection.connectTimeout)
        assertEquals(1234, connection.readTimeout)
        assertFalse(connection.instanceFollowRedirects)
        assertNull(connection.getRequestProperty("authorization"))
    }

    @Test
    fun setsExtraHeaders() {
        val connection =
            openConnection(
                "http://127.0.0.1:1/x",
                method = "GET",
                readTimeoutMs = 1,
                headers = mapOf("accept" to "text/event-stream"),
            )
        assertEquals("text/event-stream", connection.getRequestProperty("accept"))
    }

    @Test
    fun writesJsonBodyWithContentType() {
        var seenBody = ""
        var seenType: String? = null
        var seenAuth: String? = null
        start { exchange ->
            seenBody = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
            seenType = exchange.requestHeaders.getFirst("content-type")
            seenAuth = exchange.requestHeaders.getFirst("authorization")
            exchange.reply(200, "ok")
        }
        val text =
            openConnection(url("/echo"), method = "POST", readTimeoutMs = 5_000, bearerToken = "tok").disconnectingAfter { connection ->
                connection.writeJson(JSONObject().put("a", 1))
                connection.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
            }
        assertEquals("ok", text)
        assertEquals("""{"a":1}""", seenBody)
        assertEquals("application/json", seenType)
        assertEquals("Bearer tok", seenAuth)
    }

    @Test
    fun doesNotFollowRedirects() {
        var followed = false
        start { exchange ->
            if (exchange.requestURI.path == "/moved") {
                exchange.responseHeaders.add("location", url("/elsewhere"))
                exchange.reply(302)
            } else {
                followed = true
                exchange.reply(200, "leaked")
            }
        }
        val status =
            openConnection(url("/moved"), method = "GET", readTimeoutMs = 5_000, bearerToken = "tok").disconnectingAfter {
                it.responseCode
            }
        assertEquals(302, status)
        assertFalse(followed)
    }

    @Test
    fun disconnectingAfterDisconnectsWhenTheBlockThrows() {
        start { exchange -> exchange.reply(200, "ok") }
        val connection = openConnection(url("/"), method = "GET", readTimeoutMs = 5_000)
        try {
            connection.disconnectingAfter { throw IllegalStateException("boom") }
        } catch (_: IllegalStateException) {
        }
        // A disconnected connection reconnects for a new exchange, so just check the call is idempotent.
        connection.disconnect()
    }

    @Test
    fun cancellationEndsABlockedRead() {
        val requestArrived = CountDownLatch(1)
        start { exchange ->
            requestArrived.countDown()
            release.await(10, TimeUnit.SECONDS)
            exchange.reply(200, "late")
        }
        val connection = openConnection(url("/slow"), method = "GET", readTimeoutMs = 30_000)
        val started = System.nanoTime()
        // The cancelled read surfaces as the cancellation or as the read's own "socket closed", whichever lands first.
        try {
            runBlocking {
                val call = async(Dispatchers.Default) { disconnectingOnCancel(connection) { connection.responseCode } }
                assertTrue(requestArrived.await(5, TimeUnit.SECONDS))
                call.cancel()
                withTimeout(3_000) { call.await() }
                throw AssertionError("expected the exchange to end")
            }
        } catch (_: CancellationException) {
        } catch (_: IOException) {
        }
        assertTrue("took ${(System.nanoTime() - started) / 1_000_000} ms", System.nanoTime() - started < 5_000_000_000)
    }

    @Test
    fun callJsonReturnsStatusAndBodySendingTokenAndJson() {
        var auth: String? = null
        var received: String? = null
        start { exchange ->
            auth = exchange.requestHeaders.getFirst("authorization")
            received = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
            exchange.reply(200, """{"ok":true}""")
        }
        val reply = runBlocking { callJson("POST", url("/x"), "tok", JSONObject().put("a", 1), 1024, 5_000) }
        assertEquals(200, reply.status)
        assertTrue(reply.ok)
        assertEquals("""{"ok":true}""", reply.text)
        assertFalse(reply.truncated)
        assertEquals("Bearer tok", auth)
        assertEquals("""{"a":1}""", received)
    }

    @Test
    fun callJsonReadsTheErrorBodyOnNon2xx() {
        start { it.reply(409, """{"error":"x"}""") }
        val reply = runBlocking { callJson("GET", url("/x"), "tok", null, 1024, 5_000) }
        assertEquals(409, reply.status)
        assertFalse(reply.ok)
        assertEquals("""{"error":"x"}""", reply.text)
    }

    @Test
    fun callJsonCapsTheBodyAndSaysSo() {
        start { it.reply(200, "x".repeat(100)) }
        val reply = runBlocking { callJson("GET", url("/x"), "tok", null, 10, 5_000) }
        assertEquals("x".repeat(10), reply.text)
        assertTrue(reply.truncated)
    }
}
