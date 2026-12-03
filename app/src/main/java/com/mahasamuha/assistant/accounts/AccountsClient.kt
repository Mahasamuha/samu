package com.mahasamuha.assistant.accounts

import com.mahasamuha.assistant.net.callJson
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder

enum class AuthKind { None, ApiKey, OAuthMcp, Unknown }

enum class ConnectorStatus { Own, NeedsReconnect, Shared, Available, Unavailable }

data class CredentialField(
    val name: String,
    val label: String,
    val secret: Boolean,
    val required: Boolean,
)

data class Connector(
    val id: String,
    val name: String,
    val auth: AuthKind,
    val shareable: Boolean,
    val fields: List<CredentialField>,
    val status: ConnectorStatus,
    /** The owner's display name, only with [ConnectorStatus.Shared] (and then possibly null). */
    val sharedBy: String?,
    val updatedAt: String?,
)

data class Principal(
    val id: String,
    val displayName: String?,
)

/** Who a grant is for: everyone who can sign in, or one person. */
sealed interface Grantee {
    data object Everyone : Grantee

    data class Person(
        val principal: Principal,
    ) : Grantee
}

data class Grant(
    val id: String,
    val connector: String,
    val grantee: Grantee,
    val createdAt: String?,
)

data class GrantsOverview(
    val grants: List<Grant>,
    val principals: List<Principal>,
)

/** A non-2xx answer. [status] is 0 when the server couldn't be reached; [reason] is the error body's machine-readable reason. */
class AccountsException(
    val status: Int,
    val reason: String?,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

/**
 * The gateway's control routes (`docs/phase4-api.md` §2): connectors, API-key credentials and grants.
 * Secrets are write-only: they are sent in a PUT body and never read back, and nothing here logs a body.
 */
class AccountsClient(
    /** Read at each request, so a URL changed on the setup screen applies at once. No trailing slash. */
    private val baseUrl: () -> String,
    private val accessToken: suspend () -> String,
) {
    suspend fun connectors(): List<Connector> = parseConnectors(call("GET", "/connectors"))

    /** Stores [fields] (field name to value) as the person's own credential. */
    suspend fun saveCredential(
        connector: String,
        fields: Map<String, String>,
    ) {
        val body = JSONObject().put("fields", JSONObject(fields))
        call("PUT", "/credentials/${segment(connector)}", body)
    }

    suspend fun removeCredential(connector: String) {
        call("DELETE", "/credentials/${segment(connector)}")
    }

    /** Starts an OAuth connection and returns the https page to sign in on; the authorization server redirects to the app, which then calls [finishConnect]. */
    suspend fun startConnect(connector: String): String {
        val reply = call("POST", "/connect/${segment(connector)}/start")
        return requireHttpsUrl(reply.optString("authorizationUrl"))
    }

    /**
     * Hands the redirect's authorization response to the server, which checks it belongs to this person and
     * [connector] and exchanges the code. Throws [AccountsException] with the server's reason on failure.
     */
    suspend fun finishConnect(
        connector: String,
        redirect: ConnectRedirect,
    ) {
        val body = JSONObject().put("state", redirect.state)
        redirect.code?.let { body.put("code", it) }
        redirect.error?.let { body.put("error", it) }
        redirect.iss?.let { body.put("iss", it) }
        call("POST", "/connect/${segment(connector)}/finish", body)
    }

    suspend fun grants(): GrantsOverview = parseGrantsOverview(call("GET", "/grants"))

    suspend fun createGrant(
        connector: String,
        grantee: Grantee,
    ): Grant {
        val id =
            when (grantee) {
                Grantee.Everyone -> EVERYONE
                is Grantee.Person -> grantee.principal.id
            }
        val body = JSONObject().put("connector", connector).put("grantee", id)
        return parseGrant(call("POST", "/grants", body))
    }

    suspend fun revokeGrant(grantId: String) {
        call("DELETE", "/grants/${segment(grantId)}")
    }

    private fun segment(value: String): String = URLEncoder.encode(value, Charsets.UTF_8)

    private suspend fun call(
        method: String,
        path: String,
        body: JSONObject? = null,
    ): JSONObject {
        try {
            val reply =
                callJson(
                    method,
                    "${baseUrl()}$path",
                    accessToken(),
                    body,
                    MAX_RESPONSE_BYTES,
                    READ_TIMEOUT_MS,
                    mapOf("accept" to "application/json"),
                )
            if (!reply.ok) throw parseError(reply.status, reply.text)
            return if (reply.text.isBlank()) JSONObject() else JSONObject(reply.text)
        } catch (e: IOException) {
            throw AccountsException(0, "unreachable", "Couldn't reach the server", e)
        } catch (e: JSONException) {
            throw AccountsException(0, "bad_response", "The server sent an unreadable answer", e)
        }
    }

    private companion object {
        const val READ_TIMEOUT_MS = 20_000
        const val MAX_RESPONSE_BYTES = 256 * 1024
    }
}

private const val EVERYONE = "everyone"

/** Anything but an https URL (or none at all) is a broken or hostile answer; it is never opened. */
internal fun requireHttpsUrl(url: String): String {
    if (!url.startsWith("https://", ignoreCase = true) || url.length <= "https://".length) {
        throw AccountsException(0, "bad_response", "The server sent an unusable sign-in address")
    }
    return url
}

private fun JSONObject.stringOrNull(key: String): String? = if (isNull(key)) null else getString(key)

/** The error envelope `{ "error": { "message", "code", "reason" } }`; a body in any other shape gives a null reason. */
internal fun parseError(
    status: Int,
    body: String,
): AccountsException {
    val error =
        try {
            JSONObject(body).optJSONObject("error")
        } catch (e: JSONException) {
            null
        }
    val reason = error?.stringOrNull("reason")
    val message = error?.stringOrNull("message") ?: "Request failed with $status"
    return AccountsException(status, reason, message)
}

internal fun parseConnectors(json: JSONObject): List<Connector> {
    val array = json.getJSONArray("connectors")
    return (0 until array.length()).map { parseConnector(array.getJSONObject(it)) }
}

internal fun parseConnector(json: JSONObject): Connector {
    val fields = json.optJSONArray("fields")
    return Connector(
        id = json.getString("id"),
        name = json.getString("name"),
        auth =
            when (json.stringOrNull("auth")) {
                "none" -> AuthKind.None
                "api_key" -> AuthKind.ApiKey
                "oauth_mcp" -> AuthKind.OAuthMcp
                else -> AuthKind.Unknown
            },
        shareable = json.optBoolean("shareable", false),
        fields =
            (0 until (fields?.length() ?: 0)).map {
                val field = fields!!.getJSONObject(it)
                CredentialField(
                    name = field.getString("name"),
                    label = field.optString("label", field.getString("name")),
                    secret = field.optBoolean("secret", true),
                    required = field.optBoolean("required", false),
                )
            },
        // An unknown status greys the row out rather than offering actions we can't vouch for.
        status =
            when (json.stringOrNull("status")) {
                "own" -> ConnectorStatus.Own
                "needs_reconnect" -> ConnectorStatus.NeedsReconnect
                "shared" -> ConnectorStatus.Shared
                "available" -> ConnectorStatus.Available
                else -> ConnectorStatus.Unavailable
            },
        sharedBy = json.optJSONObject("sharedBy")?.stringOrNull("displayName"),
        updatedAt = json.stringOrNull("updatedAt"),
    )
}

private fun parsePrincipal(json: JSONObject) = Principal(json.getString("id"), json.stringOrNull("displayName"))

internal fun parseGrant(json: JSONObject): Grant {
    val grantee = json.get("grantee")
    return Grant(
        id = json.getString("id"),
        connector = json.getString("connector"),
        grantee = if (grantee is JSONObject) Grantee.Person(parsePrincipal(grantee)) else Grantee.Everyone,
        createdAt = json.stringOrNull("createdAt"),
    )
}

internal fun parseGrantsOverview(json: JSONObject): GrantsOverview {
    val grants = json.getJSONArray("grants")
    val principals = json.getJSONArray("principals")
    return GrantsOverview(
        grants = (0 until grants.length()).map { parseGrant(grants.getJSONObject(it)) },
        principals = (0 until principals.length()).map { parsePrincipal(principals.getJSONObject(it)) },
    )
}
