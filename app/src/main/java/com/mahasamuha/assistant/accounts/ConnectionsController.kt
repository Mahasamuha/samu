package com.mahasamuha.assistant.accounts

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.mahasamuha.assistant.auth.NotSignedInException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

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
    val destination: Destination = Destination.List,
) {
    fun connector(id: String): Connector? = connectors.firstOrNull { it.id == id }
}

/**
 * Screen state and the calls behind it. Every mutation is followed by a reload, so the screen shows what
 * the server says rather than what we assume. Failures become a short message in [ConnectionsState.error].
 */
class ConnectionsController(
    private val client: AccountsClient,
    private val scope: CoroutineScope,
) {
    var state by mutableStateOf(ConnectionsState())
        private set

    fun refresh() {
        launchCall { reload() }
    }

    fun open(destination: Destination) {
        state = state.copy(destination = destination, error = null)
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
        state = state.copy(destination = previous, error = null)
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

    /** UI boundary: runs [block] with the busy flag set and turns its failure into the error message. */
    private fun launchCall(
        fields: List<CredentialField> = emptyList(),
        block: suspend () -> Unit,
    ) {
        state = state.copy(busy = true, error = null)
        scope.launch {
            try {
                block()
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
                state = state.copy(busy = false, loading = false)
            }
        }
    }
}
