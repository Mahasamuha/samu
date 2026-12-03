package com.mahasamuha.assistant.accounts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionsLogicTest {
    private fun connector(
        status: ConnectorStatus,
        auth: AuthKind = AuthKind.ApiKey,
        sharedBy: String? = null,
        shareable: Boolean = auth == AuthKind.ApiKey,
    ) = Connector("plex", "Plex", auth, shareable, emptyList(), status, sharedBy, null)

    @Test
    fun principalLabelShowsNameAndIdPrefix() {
        assertEquals("Alex (0b9e12)", principalLabel(Principal("0b9e12aa-1111", "Alex")))
        assertEquals("Unnamed user (0b9e12)", principalLabel(Principal("0b9e12aa-1111", null)))
        assertEquals("Everyone", granteeLabel(Grantee.Everyone))
        assertEquals("Alex (abc)", principalLabel(Principal("abc", "Alex")))
    }

    @Test
    fun statusLabels() {
        assertEquals("Connected", statusLabel(connector(ConnectorStatus.Own)))
        assertEquals("Shared by Owner", statusLabel(connector(ConnectorStatus.Shared, sharedBy = "Owner")))
        assertEquals("Shared by another user", statusLabel(connector(ConnectorStatus.Shared)))
        assertEquals("Not set up", statusLabel(connector(ConnectorStatus.Available)))
        assertEquals("Needs reconnect", statusLabel(connector(ConnectorStatus.NeedsReconnect, AuthKind.OAuthMcp)))
        assertEquals("Unavailable", statusLabel(connector(ConnectorStatus.Unavailable)))
        assertEquals("Built in", statusLabel(connector(ConnectorStatus.Own, AuthKind.None)))
    }

    @Test
    fun onlyAvailableApiKeyRowsOpenAndOnlyOwnShareableOnesShare() {
        assertTrue(hasDetail(connector(ConnectorStatus.Available)))
        assertTrue(hasDetail(connector(ConnectorStatus.Shared)))
        assertFalse(hasDetail(connector(ConnectorStatus.Unavailable)))
        assertFalse(hasDetail(connector(ConnectorStatus.Available, AuthKind.OAuthMcp)))
        assertFalse(hasDetail(connector(ConnectorStatus.Own, AuthKind.None)))
        assertTrue(isDimmed(connector(ConnectorStatus.Unavailable)))
        assertTrue(canShare(connector(ConnectorStatus.Own)))
        assertFalse(canShare(connector(ConnectorStatus.Shared)))
        assertFalse(canShare(connector(ConnectorStatus.Own, AuthKind.OAuthMcp)))
    }

    private val fields =
        listOf(
            CredentialField("token", "Plex token", secret = true, required = true),
            CredentialField("url", "Server URL", secret = false, required = true),
            CredentialField("tlsName", "Certificate name", secret = false, required = false),
        )

    @Test
    fun missingRequiredFieldsAreReported() {
        assertEquals(
            listOf("Plex token is required", "Server URL is required"),
            fieldProblems(fields, mapOf("token" to "  ", "tlsName" to "x")),
        )
        assertTrue(fieldProblems(fields, mapOf("token" to "t", "url" to "u")).isEmpty())
    }

    @Test
    fun overlongFieldIsReported() {
        val problems = fieldProblems(fields, mapOf("token" to "t", "url" to "u".repeat(4_097)))
        assertEquals(listOf("Server URL is too long"), problems)
    }

    @Test
    fun sendsTrimmedValuesAndOmitsBlankOptionals() {
        val sent = fieldsToSend(fields, mapOf("token" to " t ", "url" to "u", "tlsName" to "  ", "stray" to "x"))
        assertEquals(mapOf("token" to "t", "url" to "u"), sent)
    }

    @Test
    fun granteeOptionsExcludeExistingGrantsForThatConnectorOnly() {
        val alex = Principal("a1", "Alex")
        val sam = Principal("b2", "Sam")
        val overview =
            GrantsOverview(
                grants =
                    listOf(
                        Grant("g1", "brave", Grantee.Person(alex), null),
                        Grant("g2", "brave", Grantee.Everyone, null),
                        Grant("g3", "plex", Grantee.Person(sam), null),
                    ),
                principals = listOf(alex, sam),
            )
        assertEquals(listOf<Grantee>(Grantee.Person(sam)), granteeOptions(overview, "brave"))
        assertEquals(listOf(Grantee.Everyone, Grantee.Person(alex)), granteeOptions(overview, "plex"))
    }

    @Test
    fun warningsNameTheOwnerOrGrantee() {
        val shared = connector(ConnectorStatus.Shared, sharedBy = "Owner")
        assertTrue(sharedWarning(shared).contains("Owner's account"))
        val warning = grantWarning(Grantee.Person(Principal("0b9e12aa", "Alex")), shared)
        assertTrue(warning.startsWith("Alex (0b9e12) will use your Plex key as you."))
    }

    @Test
    fun errorsDescribedByReasonNotServerText() {
        assertEquals("Server unavailable, try again", describeError(AccountsException(503, "accounts_unavailable", "x")))
        assertEquals("Already shared with them", describeError(AccountsException(409, "grant_exists", "x")))
        assertEquals("Server error, try again", describeError(AccountsException(500, null, "x")))
        assertEquals("Request failed (418)", describeError(AccountsException(418, null, "x")))
    }

    @Test
    fun newErrorReasonsHaveTheirOwnWording() {
        listOf("invalid_body", "payload_too_large", "wrong_auth_kind", "connector_unavailable", "identity_provider_unavailable")
            .forEach { reason ->
                val text = describeError(AccountsException(400, reason, "x"))
                assertFalse(reason, text.startsWith("Request failed"))
            }
    }

    @Test
    fun invalidFieldsNamesTheFieldByLabelWhenItCanMatchOne() {
        val fields = listOf(CredentialField("url", "Server URL", secret = false, required = true))
        val e = AccountsException(400, "invalid_fields", "Field url must be https")
        assertEquals("Check the Server URL field", describeError(e, fields))
        assertEquals("Some fields are invalid", describeError(e))
        assertEquals("Some fields are invalid", describeError(AccountsException(400, "invalid_fields", "Field zzz bad"), fields))
    }

    @Test
    fun mirrorsServerRulesLocally() {
        val key = listOf(CredentialField("apiKey", "API key", secret = true, required = true))
        assertEquals(listOf("API key should start with \"sk-ant-\""), fieldProblems(key, mapOf("apiKey" to "abc"), "anthropic"))
        assertTrue(fieldProblems(key, mapOf("apiKey" to "sk-ant-xyz"), "anthropic").isEmpty())
        assertTrue(fieldProblems(key, mapOf("apiKey" to "abc"), "brave").isEmpty())
        assertEquals(listOf("API key can't start with \"env.\""), fieldProblems(key, mapOf("apiKey" to "env.FOO"), "brave"))

        val plex = listOf(CredentialField("url", "Server URL", secret = false, required = true))
        assertEquals(listOf("Server URL must start with https://"), fieldProblems(plex, mapOf("url" to "http://plex"), "plex"))
        assertTrue(fieldProblems(plex, mapOf("url" to "https://plex"), "plex").isEmpty())
    }

    @Test
    fun oauthRowsOfferOneActionPerStatus() {
        fun action(status: ConnectorStatus) = oauthAction(connector(status, AuthKind.OAuthMcp))
        assertEquals(OAuthAction.Connect, action(ConnectorStatus.Available))
        assertEquals(OAuthAction.Reconnect, action(ConnectorStatus.NeedsReconnect))
        assertEquals(OAuthAction.Disconnect, action(ConnectorStatus.Own))
        assertNull(action(ConnectorStatus.Unavailable))
        assertNull(action(ConnectorStatus.Shared))
        assertNull(oauthAction(connector(ConnectorStatus.Available, AuthKind.ApiKey)))
        assertNull(oauthAction(connector(ConnectorStatus.Own, AuthKind.None)))
        assertNull(oauthAction(connector(ConnectorStatus.Available, AuthKind.Unknown)))
        assertEquals("reconnect", OAuthAction.Reconnect.label)
    }

    @Test
    fun redirectParsingKeepsOnlyTheFourParametersAndDecodesThem() {
        val r =
            parseConnectRedirect(
                "com.mahasamuha.assistant.connect:/callback?state=a%2Bb&code=c1&iss=https%3A%2F%2Fas.example&x=1&state=again",
            )!!
        assertEquals("a+b", r.state)
        assertEquals("c1", r.code)
        assertEquals("https://as.example", r.iss)
        assertNull(r.error)
        val denied = parseConnectRedirect("com.mahasamuha.assistant.connect:/callback?error=access_denied&state=s")!!
        assertEquals("access_denied", denied.error)
        assertNull(denied.code)
    }

    @Test
    fun redirectParsingRejectsLookalikesAndMissingState() {
        assertNull(parseConnectRedirect(null))
        assertNull(parseConnectRedirect("not a uri at all"))
        assertNull(parseConnectRedirect("com.mahasamuha.assistant:/callback?state=s"))
        assertNull(parseConnectRedirect("https://evil.example/callback?state=s"))
        assertNull(parseConnectRedirect("com.mahasamuha.assistant.connect:/other?state=s"))
        assertNull(parseConnectRedirect("com.mahasamuha.assistant.connect:/callback?code=c"))
        assertNull(parseConnectRedirect("com.mahasamuha.assistant.connect:/callback?state="))
        assertNull(parseConnectRedirect("com.mahasamuha.assistant.connect:/callback"))
    }

    @Test
    fun redirectToStringHoldsNoValues() {
        assertEquals("ConnectRedirect", ConnectRedirect("secret-state", "secret-code").toString())
    }

    @Test
    fun pendingConnectIsTakenOnceByItsOwnState() {
        val pending = PendingConnect()
        assertNull(pending.take("s1"))
        pending.set("s1", "constellation")
        assertEquals("constellation", pending.take("s1"))
        assertNull(pending.take("s1"))
    }

    @Test
    fun aRedirectWithAnotherStateDoesNotConsumeThePendingFlow() {
        val pending = PendingConnect()
        pending.set("s1", "constellation")
        assertNull(pending.take("forged"))
        assertEquals("constellation", pending.take("s1"))
    }

    @Test
    fun aNewFlowReplacesTheOldOne() {
        val pending = PendingConnect()
        pending.set("s1", "constellation")
        pending.set("s2", "constellation")
        assertNull(pending.take("s1"))
        assertEquals("constellation", pending.take("s2"))
    }

    @Test
    fun authorizationStateIsReadFromTheUrl() {
        assertEquals("a+b", authorizationState("https://as.example/authorize?client_id=c&state=a%2Bb&scope=x"))
        assertEquals("s", authorizationState("https://as.example/authorize?state=s&state=other"))
        assertNull(authorizationState("https://as.example/authorize?client_id=c"))
        assertNull(authorizationState("https://as.example/authorize?state="))
        assertNull(authorizationState("not a url"))
    }

    @Test
    fun connectErrorsHaveTheirOwnMessages() {
        fun message(reason: String) = describeError(AccountsException(502, reason, "x"))
        assertEquals("That sign-in expired or was already used, try again", message("invalid_state"))
        assertEquals("Sign-in was declined", message("authorization_denied"))
        assertEquals("The sign-in answer came from an unexpected server", message("issuer_mismatch"))
        assertEquals("Couldn't finish connecting, try again", message("token_exchange_failed"))
        assertEquals("Couldn't reach that service's sign-in", message("upstream_discovery_failed"))
        assertEquals("That connector isn't set up on the server", message("connector_unavailable"))
        assertEquals("That connector doesn't connect that way", message("wrong_auth_kind"))
    }

    @Test
    fun onlyHttpsAuthorizationUrlsPass() {
        assertEquals("https://auth.example/authorize?x=1", requireHttpsUrl("https://auth.example/authorize?x=1"))
        listOf("", "http://auth.example/a", "javascript:alert(1)", "intent://x", "https://").forEach {
            try {
                requireHttpsUrl(it)
                org.junit.Assert.fail("accepted $it")
            } catch (e: AccountsException) {
                assertEquals("bad_response", e.reason)
            }
        }
    }
}
