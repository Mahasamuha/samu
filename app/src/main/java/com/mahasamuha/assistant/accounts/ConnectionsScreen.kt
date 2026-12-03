package com.mahasamuha.assistant.accounts

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.mahasamuha.assistant.ui.AppTheme
import com.mahasamuha.assistant.ui.AppType
import com.mahasamuha.assistant.ui.ConfirmDialog
import com.mahasamuha.assistant.ui.GhostButton
import com.mahasamuha.assistant.ui.Hairline
import com.mahasamuha.assistant.ui.MonoLabel
import com.mahasamuha.assistant.ui.PrimaryButton
import com.mahasamuha.assistant.ui.SecondaryButton
import com.mahasamuha.assistant.ui.StatusDot

/**
 * The connections screens: a list of connectors, a detail screen per API-key connector (write-only fields,
 * remove, share), and a share screen. Navigation is the controller's [Destination]; back steps up a level
 * and leaves through [onExit] from the list.
 */
@Composable
fun ConnectionsScreen(
    controller: ConnectionsController,
    onExit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state = controller.state
    // On every resume, so coming back from the browser shows what the server now says.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) controller.refresh() }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    BackHandler { if (!controller.back()) onExit() }

    Surface(modifier = modifier.fillMaxSize(), color = AppTheme.colors.surface) {
        Column(
            modifier =
                Modifier
                    .safeDrawingPadding()
                    .verticalScroll(rememberScrollState())
                    .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val destination = state.destination
            val connector = (destination as? Destination.Detail)?.connectorId ?: (destination as? Destination.Share)?.connectorId
            val selected = connector?.let(state::connector)
            Header(
                title = selected?.name ?: "Connections",
                back = if (destination == Destination.List) "← setup" else "← back",
                onBack = { if (!controller.back()) onExit() },
            )
            state.notice?.let { Text(it, style = AppType.body, color = AppTheme.colors.text) }
            state.error?.let { Text(it, style = AppType.body, color = AppTheme.colors.text) }
            when {
                state.loading -> Text("Loading…", style = AppType.body, color = AppTheme.colors.textMuted)
                destination == Destination.List -> ConnectorList(state, controller)
                selected == null -> Text("That connector is no longer there.", style = AppType.body, color = AppTheme.colors.textMuted)
                destination is Destination.Detail -> ConnectorDetail(selected, state, controller)
                destination is Destination.Share -> ShareScreen(selected, state, controller)
            }
        }
    }
}

/** One emitter for a screen's content, spaced like the page around it. */
@Composable
private fun Section(content: @Composable ColumnScope.() -> Unit) =
    Column(verticalArrangement = Arrangement.spacedBy(16.dp), content = content)

@Composable
private fun Header(
    title: String,
    back: String,
    onBack: () -> Unit,
) = Section {
    GhostButton(back, onBack)
    MonoLabel("samu by mahasamuha")
    Text(title, style = AppType.h3, color = AppTheme.colors.text)
}

@Composable
private fun ConnectorList(
    state: ConnectionsState,
    controller: ConnectionsController,
) = Section {
    val colors = AppTheme.colors
    Text(
        "Services Samu can use for you. Keys you add are stored on the server and never shown again.",
        style = AppType.body,
        color = colors.textBody,
    )
    var confirmDisconnect by remember { mutableStateOf<Connector?>(null) }
    val onOAuthAction = { connector: Connector, action: OAuthAction ->
        if (action == OAuthAction.Disconnect) confirmDisconnect = connector else controller.connect(connector)
    }
    state.connectors.forEach { connector ->
        Hairline()
        val tappable = hasDetail(connector)
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier =
                Modifier
                    .fillMaxWidth()
                    .alpha(if (isDimmed(connector)) 0.5f else 1f)
                    .let { if (tappable) it.clickable { controller.open(Destination.Detail(connector.id)) } else it },
        ) {
            StatusDot(connector.status == ConnectorStatus.Own || connector.status == ConnectorStatus.Shared)
            Column(modifier = Modifier.weight(1f)) {
                Text(connector.name, style = AppType.body, color = colors.text)
                Text(statusLabel(connector), style = AppType.caption, color = colors.textMuted)
            }
            if (tappable) Text("›", style = AppType.body, color = colors.textMuted)
            oauthAction(connector)?.let { action ->
                GhostButton(action.label, { if (!state.busy) onOAuthAction(connector, action) })
            }
        }
    }
    if (state.busy) Text("Working…", style = AppType.caption, color = colors.textMuted)
    GhostButton("refresh", controller::refresh)

    confirmDisconnect?.let { connector ->
        ConfirmDialog(
            title = "Disconnect ${connector.name}?",
            text = "Samu loses access to your ${connector.name} account. You can connect again later.",
            confirmLabel = "Disconnect",
            onConfirm = {
                confirmDisconnect = null
                controller.remove(connector)
            },
            onDismiss = { confirmDisconnect = null },
        )
    }
}

@Composable
private fun ConnectorDetail(
    connector: Connector,
    state: ConnectionsState,
    controller: ConnectionsController,
) = Section {
    val colors = AppTheme.colors
    // Typed values live only here. They are cleared after a save and never filled from the server.
    val values = remember(connector.id) { mutableStateMapOf<String, String>() }
    var confirmRemove by remember { mutableStateOf(false) }

    Text(statusLabel(connector), style = AppType.body, color = colors.text)
    if (connector.status == ConnectorStatus.Shared) {
        Text(sharedWarning(connector), style = AppType.body, color = colors.textBody)
    }
    if (connector.status == ConnectorStatus.Own) {
        Text(
            "Your key is stored on the server. It can't be shown again, only replaced or removed.",
            style = AppType.body,
            color = colors.textBody,
        )
    }

    MonoLabel(if (connector.status == ConnectorStatus.Own) "replace key" else "add your own key")
    connector.fields.forEach { field ->
        OutlinedTextField(
            value = values[field.name].orEmpty(),
            onValueChange = { values[field.name] = it },
            label = { Text(if (field.required) field.label else "${field.label} (optional)") },
            singleLine = true,
            visualTransformation = if (field.secret) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = KeyboardOptions(keyboardType = if (field.secret) KeyboardType.Password else KeyboardType.Uri),
            textStyle = AppType.body,
            modifier = Modifier.fillMaxWidth(),
        )
    }
    val saveLabel = if (connector.status == ConnectorStatus.Own) "replace" else "save"
    PrimaryButton(if (state.busy) "working…" else saveLabel, onClick = {
        if (!state.busy) controller.save(connector, values.toMap(), onSaved = { values.clear() })
    })

    if (connector.status == ConnectorStatus.Own) {
        Hairline()
        if (canShare(connector)) {
            SecondaryButton("share", { controller.open(Destination.Share(connector.id)) })
        }
        GhostButton("remove my key", { confirmRemove = true })
    }

    if (confirmRemove) {
        ConfirmDialog(
            title = "Remove your ${connector.name} key?",
            text = "It's deleted from the server, and anyone you shared it with loses access.",
            confirmLabel = "Remove",
            onConfirm = {
                confirmRemove = false
                controller.remove(connector)
            },
            onDismiss = { confirmRemove = false },
        )
    }
}

@Composable
private fun ShareScreen(
    connector: Connector,
    state: ConnectionsState,
    controller: ConnectionsController,
) = Section {
    val colors = AppTheme.colors
    val overview = state.overview
    var picked by remember { mutableStateOf<Grantee?>(null) }
    var confirming by remember { mutableStateOf(false) }

    if (overview == null) {
        Text(if (state.busy) "Loading…" else "Couldn't load who it's shared with.", style = AppType.body, color = colors.textMuted)
        if (!state.busy) GhostButton("retry", { controller.open(Destination.Share(connector.id)) })
        return@Section
    }

    MonoLabel("shared with")
    val grants = overview.grants.filter { it.connector == connector.id }
    if (grants.isEmpty()) Text("Nobody.", style = AppType.body, color = colors.textMuted)
    grants.forEach { grant ->
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(granteeLabel(grant.grantee), style = AppType.body, color = colors.text, modifier = Modifier.weight(1f))
            GhostButton("revoke", { if (!state.busy) controller.revoke(grant) })
        }
    }

    Hairline()
    MonoLabel("share with")
    val options = granteeOptions(overview, connector.id)
    if (options.isEmpty()) Text("Everyone who could be added already has it.", style = AppType.body, color = colors.textMuted)
    options.forEach { option ->
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().clickable { picked = option },
        ) {
            StatusDot(option == picked)
            Text(granteeLabel(option), style = AppType.body, color = colors.text)
        }
    }
    val choice = picked.takeIf { it in options }
    if (choice != null) PrimaryButton("share…", { confirming = true })

    if (confirming && choice != null) {
        ConfirmDialog(
            title = "Share ${connector.name}?",
            text = grantWarning(choice, connector),
            confirmLabel = "Share",
            onConfirm = {
                confirming = false
                picked = null
                controller.share(connector, choice)
            },
            onDismiss = { confirming = false },
        )
    }
}
