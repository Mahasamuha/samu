package com.mahasamuha.assistant.accounts

import java.net.URI
import java.net.URLDecoder

private const val MAX_FIELD_LENGTH = 4_096
private const val ID_SUFFIX_LENGTH = 6
private const val ENV_PREFIX = "env."
private const val ANTHROPIC_KEY_PREFIX = "sk-ant-"
private const val HTTPS_PREFIX = "https://"

/** "Alex (0b9e12)": the id prefix keeps a display name from passing for someone else's. */
fun principalLabel(principal: Principal): String = "${principal.displayName ?: "Unnamed user"} (${principal.id.take(ID_SUFFIX_LENGTH)})"

fun granteeLabel(grantee: Grantee): String =
    when (grantee) {
        Grantee.Everyone -> "Everyone"
        is Grantee.Person -> principalLabel(grantee.principal)
    }

/** A short name for the owner in prose, without the id suffix. */
private fun ownerName(name: String?): String = name ?: "another user"

fun statusLabel(connector: Connector): String =
    when (connector.auth) {
        AuthKind.None -> {
            "Built in"
        }

        AuthKind.Unknown -> {
            "Unavailable"
        }

        else -> {
            when (connector.status) {
                ConnectorStatus.Own -> "Connected"
                ConnectorStatus.NeedsReconnect -> "Needs reconnect"
                ConnectorStatus.Shared -> "Shared by ${ownerName(connector.sharedBy)}"
                ConnectorStatus.Available -> "Not set up"
                ConnectorStatus.Unavailable -> "Unavailable"
            }
        }
    }

/** Rows that can't be acted on are greyed out. */
fun isDimmed(connector: Connector): Boolean = connector.auth == AuthKind.Unknown || connector.status == ConnectorStatus.Unavailable

/** Only API-key connectors have a detail screen; OAuth rows carry their one action inline (see [oauthAction]). */
fun hasDetail(connector: Connector): Boolean = connector.auth == AuthKind.ApiKey && connector.status != ConnectorStatus.Unavailable

enum class OAuthAction(
    val label: String,
) {
    Connect("connect"),
    Reconnect("reconnect"),
    Disconnect("disconnect"),
}

/** The one action an OAuth row offers for its status; null for other kinds and for rows that can't be acted on. */
fun oauthAction(connector: Connector): OAuthAction? =
    if (connector.auth != AuthKind.OAuthMcp) {
        null
    } else {
        when (connector.status) {
            ConnectorStatus.Available -> OAuthAction.Connect
            ConnectorStatus.NeedsReconnect -> OAuthAction.Reconnect
            ConnectorStatus.Own -> OAuthAction.Disconnect
            ConnectorStatus.Shared, ConnectorStatus.Unavailable -> null
        }
    }

/** The scheme and path the authorization server redirects to (`docs/phase4-api.md` §2); the manifest filters on the scheme. */
const val CONNECT_REDIRECT_SCHEME = "com.mahasamuha.assistant.connect"
private const val CONNECT_REDIRECT_PATH = "/callback"

/**
 * The authorization response as it arrived in the redirect, to be posted to the gateway unchanged. Holds a one-time
 * code and the state, so it is never logged and its `toString` is empty of values.
 */
class ConnectRedirect(
    val state: String,
    val code: String? = null,
    val error: String? = null,
    val iss: String? = null,
) {
    override fun toString() = "ConnectRedirect"
}

/**
 * Reads `state`, `code`, `error` and `iss` (the first value of each, nothing else) from the redirect [uri]. Null when
 * it isn't a redirect to our callback or carries no `state`: anything can fire the intent, so a lookalike is ignored.
 */
fun parseConnectRedirect(uri: String?): ConnectRedirect? {
    val parsed = uri?.let { runCatching { URI(it) }.getOrNull() } ?: return null
    if (parsed.scheme != CONNECT_REDIRECT_SCHEME || parsed.rawPath != CONNECT_REDIRECT_PATH) return null
    val values = queryValues(parsed.rawQuery, CONNECT_REDIRECT_PARAMS)
    val state = values["state"]?.takeIf { it.isNotEmpty() } ?: return null
    return ConnectRedirect(state, values["code"], values["error"], values["iss"])
}

/** The `state` of an authorization URL: what the redirect must carry back for [PendingConnect] to accept it. Null when absent or empty. */
fun authorizationState(url: String): String? =
    runCatching { URI(url) }
        .getOrNull()
        ?.let { queryValues(it.rawQuery, setOf("state"))["state"] }
        ?.takeIf { it.isNotEmpty() }

private val CONNECT_REDIRECT_PARAMS = setOf("state", "code", "error", "iss")

/** The decoded first value of each of [names] in a raw query string; anything else is ignored. */
private fun queryValues(
    rawQuery: String?,
    names: Set<String>,
): Map<String, String> {
    val values = mutableMapOf<String, String>()
    rawQuery.orEmpty().split('&').forEach { pair ->
        val name = URLDecoder.decode(pair.substringBefore('='), Charsets.UTF_8)
        if (name in names && name !in values && '=' in pair) {
            values[name] = URLDecoder.decode(pair.substringAfter('='), Charsets.UTF_8)
        }
    }
    return values
}

const val CONNECTED_NOTICE = "Connected"

fun canShare(connector: Connector): Boolean = connector.shareable && connector.status == ConnectorStatus.Own

fun sharedWarning(connector: Connector): String =
    "Requests made with this key run as ${ownerName(connector.sharedBy)}'s account, not yours. " +
        "Add your own key to use yours instead."

fun grantWarning(
    grantee: Grantee,
    connector: Connector,
): String =
    "${granteeLabel(grantee)} will use your ${connector.name} key as you. Their requests run on your account, " +
        "and the usage and cost land on it. You can revoke this at any time."

/** What the form needs fixed, one message per problem; empty when [values] can be sent. Mirrors the server's rules for [connectorId]. */
fun fieldProblems(
    fields: List<CredentialField>,
    values: Map<String, String>,
    connectorId: String? = null,
): List<String> =
    fields.mapNotNull { field ->
        val value = values[field.name].orEmpty().trim()
        when {
            field.required && value.isEmpty() -> {
                "${field.label} is required"
            }

            value.length > MAX_FIELD_LENGTH -> {
                "${field.label} is too long"
            }

            value.startsWith(ENV_PREFIX) -> {
                "${field.label} can't start with \"$ENV_PREFIX\""
            }

            value.isNotEmpty() && connectorId == "anthropic" && field.name == "apiKey" && !value.startsWith(ANTHROPIC_KEY_PREFIX) -> {
                "${field.label} should start with \"$ANTHROPIC_KEY_PREFIX\""
            }

            value.isNotEmpty() && connectorId == "plex" && field.name == "url" && !value.startsWith(HTTPS_PREFIX, ignoreCase = true) -> {
                "${field.label} must start with https://"
            }

            else -> {
                null
            }
        }
    }

/** The values to send: trimmed, with blank optional fields left out. */
fun fieldsToSend(
    fields: List<CredentialField>,
    values: Map<String, String>,
): Map<String, String> =
    fields
        .mapNotNull { field -> values[field.name]?.trim()?.takeIf { it.isNotEmpty() }?.let { field.name to it } }
        .toMap()

/** Grantee choices not already granted for a connector: everyone, then each known person. */
fun granteeOptions(
    overview: GrantsOverview,
    connector: String,
): List<Grantee> {
    val granted = overview.grants.filter { it.connector == connector }.map { it.grantee }
    return (listOf(Grantee.Everyone) + overview.principals.map { Grantee.Person(it) }).filter { it !in granted }
}

/**
 * A short message for a failed call, chosen by `reason` and never by the server's text. For `invalid_fields` the
 * server's message names the rejected field; [fields] (the connector's) turns that into its label.
 */
fun describeError(
    e: AccountsException,
    fields: List<CredentialField> = emptyList(),
): String =
    when (e.reason) {
        "accounts_unavailable" -> "Server unavailable, try again"
        "unreachable" -> "Can't reach the server"
        "unauthorized" -> "Sign in again"
        "rate_limited" -> "Too many requests, try again shortly"
        "invalid_fields" -> invalidFieldsMessage(e.message, fields)
        "invalid_body" -> "The request was malformed"
        "payload_too_large" -> "That's too large to send"
        "wrong_auth_kind" -> "That connector doesn't connect that way"
        "connector_unavailable" -> "That connector isn't set up on the server"
        "invalid_state" -> "That sign-in expired or was already used, try again"
        "authorization_denied" -> "Sign-in was declined"
        "issuer_mismatch" -> "The sign-in answer came from an unexpected server"
        "token_exchange_failed" -> "Couldn't finish connecting, try again"
        "upstream_discovery_failed" -> "Couldn't reach that service's sign-in"
        "bad_response" -> "The server sent an unreadable answer"
        "identity_provider_unavailable" -> "Sign-in service unavailable, try again"
        "no_credential" -> "There's nothing to change here"
        "not_shareable" -> "This connector can't be shared"
        "invalid_grantee" -> "That person isn't available"
        "grant_exists" -> "Already shared with them"
        "unknown_connector", "not_found" -> "That no longer exists"
        else -> if (e.status >= 500) "Server error, try again" else "Request failed (${e.status})"
    }

private fun invalidFieldsMessage(
    serverMessage: String?,
    fields: List<CredentialField>,
): String {
    val named = serverMessage?.let { text -> fields.firstOrNull { Regex("\\b${Regex.escape(it.name)}\\b").containsMatchIn(text) } }
    return if (named != null) "Check the ${named.label} field" else "Some fields are invalid"
}
