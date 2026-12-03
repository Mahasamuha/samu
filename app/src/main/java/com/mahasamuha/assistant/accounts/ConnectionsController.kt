package com.mahasamuha.assistant.accounts

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.mahasamuha.assistant.auth.NotSignedInException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

sealed interface Destination {
    data object List : Destination

    data class Detail(
        val connectorId: String,
    ) : Destination

    data class Share(
        val connectorId: String,
    ) : Destination
}

data class ConnectionsState(
    /** True until the first connector list arrives (or fails). */
    val loading: Boolean = true,
    /** A mutation or reload is in flight; the screen disables its buttons. */
    val busy: Boolean = false,
    val connectors: List<Connector> = emptyList(),
    val overview: GrantsOverview? = null,
    val error: String? = null,
    /** A one-off success line, such as "Connected". */
    val notice: String? = null,
    val destination: Destination = Destination.List,
) {
    fun connector(id: String): Connector? = connectors.firstOrNull { it.id == id }
}

/**
 * The flow started by the last Connect tap: its authorization `state` and connector, kept in memory until the
 * redirect comes back so it can be routed to that connector's finish call. A redirect is accepted only if it
 * carries the same `state`, since anything can fire the redirect intent. Process-scoped: if the process dies in
 * the browser, the redirect is dropped and the pending state simply expires on the server.
 */
class PendingConnect {
    private var pending: Pair<String, String>? = null

    @Synchronized
    fun set(
        state: String,
        connectorId: String,
    ) {
        pending = state to connectorId
    }

    /**
     * The connector of the remembered flow when [state] is its state, forgotten as it is returned. A different
     * state returns null and leaves the remembered flow alone.
     */
    @Synchronized
    fun take(state: String): String? {
        val (expected, connectorId) = pending ?: return null
        if (state != expected) return null
        pending = null
        return connectorId
    }
}

/**
 * Screen state and the calls behind it. Every mutation is followed by a reload, so the screen shows what
 * the server says rather than what we assume. Failures become a short message in [ConnectionsState.error].
 */
class ConnectionsController(
    private val client: AccountsClient,
    private val scope: CoroutineScope,
    /** Shows the sign-in page (a Custom Tab); called with a URL the client has checked is https. */
    private val openAuthorization: (String) -> Unit,
    private val pendingConnect: PendingConnect,
) {
    var state by mutableStateOf(ConnectionsState())
        private set

    // Both only touched on the main thread, where [scope] runs.
    private var inFlight = 0
    private val callOrder = Mutex()

    /** Reloads the list. Keeps the notice: it is called on every resume, which isn't the person doing anything. */
    fun refresh() {
        launchCall(clearNotice = false) { reload() }
    }

    fun open(destination: Destination) {
        state = state.copy(destination = destination, error = null, notice = null)
        if (destination is Destination.Share) launchCall { reloadGrants() }
    }

    /** One step back; false when already on the list, so the caller can leave the screen. */
    fun back(): Boolean {
        val previous =
            when (val current = state.destination) {
                Destination.List -> return false
                is Destination.Detail -> Destination.List
                is Destination.Share -> Destination.Detail(current.connectorId)
            }
        state = state.copy(destination = previous, error = null, notice = null)
        return true
    }

    fun dismissError() {
        state = state.copy(error = null)
    }

    /** Saves a credential, then calls [onSaved] so the form can clear what was typed. */
    fun save(
        connector: Connector,
        values: Map<String, String>,
        onSaved: () -> Unit,
    ) {
        val problems = fieldProblems(connector.fields, values, connector.id)
        if (problems.isNotEmpty()) {
            state = state.copy(error = problems.first())
            return
        }
        launchCall(connector.fields) {
            client.saveCredential(connector.id, fieldsToSend(connector.fields, values))
            onSaved()
            reload()
        }
    }

    /** Starts (or restarts) the OAuth flow; the result arrives later through the redirect, see [finishConnect]. */
    fun connect(connector: Connector) {
        launchCall {
            val url = client.startConnect(connector.id)
            val authorizationState =
                authorizationState(url) ?: throw AccountsException(200, "bad_response", "The authorization URL has no state")
            pendingConnect.set(authorizationState, connector.id)
            openAuthorization(url)
        }
    }

    /**
     * Completes the flow with the authorization response from the redirect, then reloads. A redirect whose state
     * isn't the remembered flow's (a stray intent, or the process restarted in the browser) is ignored: the list
     * is only refreshed, and a remembered flow stays for its own redirect.
     */
    fun finishConnect(redirect: ConnectRedirect) {
        val connectorId = pendingConnect.take(redirect.state)
        if (connectorId == null) {
            refresh()
            return
        }
        launchCall {
            try {
                client.finishConnect(connectorId, redirect)
                state = state.copy(notice = CONNECTED_NOTICE)
            } finally {
                reload()
            }
        }
    }

    fun remove(connector: Connector) {
        launchCall {
            client.removeCredential(connector.id)
            reload()
        }
    }

    fun share(
        connector: Connector,
        grantee: Grantee,
    ) {
        launchCall {
            client.createGrant(connector.id, grantee)
            reloadGrants()
        }
    }

    fun revoke(grant: Grant) {
        launchCall {
            client.revokeGrant(grant.id)
            reloadGrants()
        }
    }

    private suspend fun reload() {
        val connectors = client.connectors()
        state = state.copy(connectors = connectors, loading = false)
    }

    private suspend fun reloadGrants() {
        val overview = client.grants()
        state = state.copy(overview = overview)
    }

    /**
     * UI boundary: runs [block] with the busy flag set and turns its failure into the error message. Calls run one
     * after another, so a resume refresh can't land after (and overwrite) a finish that started later.
     */
    private fun launchCall(
        fields: List<CredentialField> = emptyList(),
        clearNotice: Boolean = true,
        block: suspend () -> Unit,
    ) {
        inFlight++
        state = state.copy(busy = true, error = null, notice = if (clearNotice) null else state.notice)
        scope.launch {
            try {
                callOrder.withLock { block() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: AccountsException) {
                state = state.copy(error = describeError(e, fields))
            } catch (e: NotSignedInException) {
                state = state.copy(error = "Not signed in")
            } catch (e: Exception) {
                // E.g. the token key is locked; the message could echo input, so it isn't shown or logged.
                state = state.copy(error = "Something went wrong, try again")
            } finally {
                inFlight--
                state = state.copy(busy = inFlight > 0, loading = false)
            }
        }
    }
}
