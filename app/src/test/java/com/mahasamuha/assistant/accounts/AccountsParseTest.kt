package com.mahasamuha.assistant.accounts

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountsParseTest {
    private val connectorsJson =
        """
        {"connectors":[
          {"id":"plex","name":"Plex","auth":"api_key","shareable":true,
           "fields":[
             {"name":"token","label":"Plex token","secret":true,"required":true},
             {"name":"url","label":"Server URL","secret":false,"required":true},
             {"name":"tlsName","label":"Certificate name","secret":false,"required":false}],
           "status":"shared","sharedBy":{"displayName":"Owner Name"},"updatedAt":null},
          {"id":"brave","name":"Brave","auth":"api_key","shareable":true,
           "fields":[{"name":"apiKey","label":"API key","secret":true,"required":true}],
           "status":"own","sharedBy":null,"updatedAt":"2026-11-30T12:00:00Z"},
          {"id":"weather","name":"Weather","auth":"none","shareable":false,"status":"own","sharedBy":null,"updatedAt":null},
          {"id":"constellation","name":"Constellation","auth":"oauth_mcp","shareable":false,
           "status":"unavailable","sharedBy":null,"updatedAt":null}
        ]}
        """.trimIndent()

    @Test
    fun parsesASharedMultiFieldConnector() {
        val plex = parseConnectors(JSONObject(connectorsJson))[0]
        assertEquals(AuthKind.ApiKey, plex.auth)
        assertEquals(ConnectorStatus.Shared, plex.status)
        assertEquals("Owner Name", plex.sharedBy)
        assertNull(plex.updatedAt)
        assertEquals(listOf("token", "url", "tlsName"), plex.fields.map { it.name })
        assertEquals(listOf(true, false, false), plex.fields.map { it.secret })
        assertEquals(listOf(true, true, false), plex.fields.map { it.required })
    }

    @Test
    fun parsesOwnConnectorWithNullSharedBy() {
        val brave = parseConnectors(JSONObject(connectorsJson))[1]
        assertEquals(ConnectorStatus.Own, brave.status)
        assertNull(brave.sharedBy)
        assertEquals("2026-11-30T12:00:00Z", brave.updatedAt)
    }

    @Test
    fun missingFieldsGivesAnEmptyList() {
        val connectors = parseConnectors(JSONObject(connectorsJson))
        assertTrue(connectors[2].fields.isEmpty())
        assertEquals(AuthKind.None, connectors[2].auth)
        assertEquals(AuthKind.OAuthMcp, connectors[3].auth)
        assertEquals(ConnectorStatus.Unavailable, connectors[3].status)
    }

    @Test
    fun sharedWithNoDisplayNameKeepsNullName() {
        val json = JSONObject("""{"id":"a","name":"A","auth":"api_key","status":"shared","sharedBy":{"displayName":null}}""")
        assertNull(parseConnector(json).sharedBy)
    }

    @Test
    fun unknownStatusAndAuthAreSafeDefaults() {
        val connector = parseConnector(JSONObject("""{"id":"a","name":"A","auth":"future","status":"future"}"""))
        assertEquals(AuthKind.Unknown, connector.auth)
        assertEquals(ConnectorStatus.Unavailable, connector.status)
        assertTrue(isDimmed(connector))
        assertTrue(!hasDetail(connector))
    }

    @Test
    fun parsesGrantsWithPersonAndEveryoneGrantees() {
        val overview =
            parseGrantsOverview(
                JSONObject(
                    """
                    {"grants":[
                      {"id":"g1","connector":"brave","grantee":{"id":"0b9e12aa","displayName":"Alex"},"createdAt":"2026-11-30T12:00:00Z"},
                      {"id":"g2","connector":"pirate_weather","grantee":"everyone","createdAt":"2026-11-30T12:00:00Z"}],
                     "principals":[{"id":"0b9e12aa","displayName":"Alex"},{"id":"ffee0011","displayName":null}]}
                    """.trimIndent(),
                ),
            )
        assertEquals(Grantee.Person(Principal("0b9e12aa", "Alex")), overview.grants[0].grantee)
        assertEquals(Grantee.Everyone, overview.grants[1].grantee)
        assertEquals("pirate_weather", overview.grants[1].connector)
        assertNull(overview.principals[1].displayName)
    }

    @Test
    fun parsesTheGatewayErrorEnvelope() {
        val e =
            parseError(
                403,
                """{"error":{"message":"No language model access","code":403,"reason":"no_model_access"}}""",
            )
        assertEquals(403, e.status)
        assertEquals("no_model_access", e.reason)
        assertEquals("No language model access", e.message)
    }

    @Test
    fun errorBodyInAnotherShapeHasNoReason() {
        assertNull(parseError(502, "<html>bad gateway</html>").reason)
        assertNull(parseError(500, "").reason)
        assertNull(parseError(404, """{"error":{"message":"x","code":404}}""").reason)
    }
}
