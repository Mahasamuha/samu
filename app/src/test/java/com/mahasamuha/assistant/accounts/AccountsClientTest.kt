package com.mahasamuha.assistant.accounts

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress

/** The client against an in-process HTTP server: methods, paths, bodies, the bearer header and error mapping. */
class AccountsClientTest {
    private val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)

    private class Seen(
        val method: String,
        val path: String,
        val auth: String?,
        val body: String,
    )

    private var seen: Seen? = null

    private fun client() = AccountsClient({ "http://127.0.0.1:${server.address.port}" }, { "tok" })

    private fun start(
        status: Int,
        body: String = "",
    ) {
        server.createContext("/") { exchange: HttpExchange ->
            seen =
                Seen(
                    exchange.requestMethod,
                    exchange.requestURI.rawPath,
                    exchange.requestHeaders.getFirst("authorization"),
                    exchange.requestBody.readBytes().toString(Charsets.UTF_8),
                )
            val bytes = body.toByteArray()
            exchange.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            if (bytes.isNotEmpty()) exchange.responseBody.use { it.write(bytes) }
            exchange.close()
        }
        server.start()
    }

    @After
    fun stop() = server.stop(0)

    @Test
    fun savesCredentialAsPutWithFieldsBodyAndBearer() =
        runBlocking {
            start(200, """{"connector":"plex","status":"own","updatedAt":"2026-11-30T12:00:00Z"}""")
            client().saveCredential("plex", mapOf("token" to "secret-value", "url" to "https://x"))
            val s = seen!!
            assertEquals("PUT", s.method)
            assertEquals("/credentials/plex", s.path)
            assertEquals("Bearer tok", s.auth)
            val fields = JSONObject(s.body).getJSONObject("fields")
            assertEquals("secret-value", fields.getString("token"))
            assertEquals("https://x", fields.getString("url"))
        }

    @Test
    fun removeCredentialHandlesAnEmpty204() =
        runBlocking {
            start(204)
            client().removeCredential("brave")
            assertEquals("DELETE", seen!!.method)
            assertEquals("/credentials/brave", seen!!.path)
        }

    @Test
    fun createGrantSendsGranteeIdOrEveryoneAndParsesTheGrant() =
        runBlocking {
            start(201, """{"id":"g1","connector":"brave","grantee":"everyone","createdAt":"t"}""")
            val grant = client().createGrant("brave", Grantee.Everyone)
            assertEquals(Grantee.Everyone, grant.grantee)
            assertEquals("everyone", JSONObject(seen!!.body).getString("grantee"))
            assertEquals("POST", seen!!.method)
            assertEquals("/grants", seen!!.path)
        }

    @Test
    fun revokeGrantDeletesByIdAndConnectorsAreParsed() =
        runBlocking {
            start(204)
            client().revokeGrant("6f1c")
            assertEquals("/grants/6f1c", seen!!.path)
            assertTrue(seen!!.body.isEmpty())
        }

    @Test
    fun errorBodyBecomesATypedException() =
        runBlocking {
            start(503, """{"error":{"message":"down","code":503,"reason":"accounts_unavailable"}}""")
            try {
                client().connectors()
                fail("expected an exception")
            } catch (e: AccountsException) {
                assertEquals(503, e.status)
                assertEquals("accounts_unavailable", e.reason)
            }
        }

    @Test
    fun unreachableServerIsAnExceptionWithStatusZero() =
        runBlocking {
            val dead = AccountsClient({ "http://127.0.0.1:1" }, { "tok" })
            try {
                dead.grants()
                fail("expected an exception")
            } catch (e: AccountsException) {
                assertEquals(0, e.status)
                assertEquals("unreachable", e.reason)
                assertNull(seen)
            }
        }
}
