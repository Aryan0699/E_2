package com.ethereumagent.agent.testclient

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.core.ChatSessionSummary
import com.ethereumagent.agent.testclient.ui.*
import kotlinx.coroutines.launch

/**
 * Sidebar (≥ 768, always visible) and mobile drawer: logo row, new chat + search, chat history grouped by
 * day, and the account row pinned to the bottom.
 */
@Composable
fun ChatSidebar(env: UiEnv, onNavigate: () -> Unit) {
    val chat = env.chat
    val c = App.colors
    val scope = rememberCoroutineScope()
    var searching by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var menuFor by remember { mutableStateOf<ChatSessionSummary?>(null) }
    var confirmDelete by remember { mutableStateOf<ChatSessionSummary?>(null) }
    var accountMenu by remember { mutableStateOf(false) }
    var themeSheet by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxHeight().fillMaxWidth().background(c.surface).statusBarsPadding().navigationBarsPadding()) {
        // 1. Logo row
        Row(Modifier.fillMaxWidth().height(Layout.topBar).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SanctmLogo(24.dp)
            T("Wallet Agent", AppType.TitleM, maxLines = 1)
        }
        // 2. Actions
        Column(Modifier.padding(horizontal = 8.dp)) {
            SidebarAction(AppIcons.SquarePen, "New chat") {
                scope.launch { chat.newChat() }; env.nav.home(); onNavigate()
            }
            SidebarAction(AppIcons.Terminal, "Smart contracts", selected = env.nav.top == Route.Contracts && chat.messages.isEmpty()) {
                scope.launch { chat.newChat() }; env.nav.open(Route.Contracts); onNavigate()
            }
            if (!searching) SidebarAction(AppIcons.Search, "Search") { searching = true }
            else Row(Modifier.padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                AppTextField("Search chats", query, { query = it }, Modifier.weight(1f), placeholder = "Search chats", showLabel = false)
                IconBtn(AppIcons.X, "Close search", { searching = false; query = "" })
            }
        }
        // 3. Chat history
        val filtered = chat.sessions.filter { query.isBlank() || (it.title ?: "").contains(query.trim(), ignoreCase = true) }
        val groups = filtered.groupBy { historyGroup(it.lastActivityMs) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(start = 8.dp, end = 8.dp, top = 8.dp, bottom = 16.dp)) {
            if (filtered.isEmpty()) item {
                T(if (query.isBlank()) "No chats yet" else "No chats match “${query.trim()}”", AppType.Caption, c.text2, Modifier.padding(horizontal = 12.dp, vertical = 12.dp))
            }
            for (group in listOf("Today", "Yesterday", "Previous 7 days", "Older")) {
                val rows = groups[group] ?: continue
                item(key = "h-$group") { Overline(group, Modifier.padding(start = 12.dp, top = 16.dp, bottom = 6.dp)) }
                items(rows, key = { it.sessionId }) { s ->
                    val contract = s.sessionId in chat.contractSessions
                    ChatListItem(
                        title = s.title?.lineSequence()?.firstOrNull()?.take(80) ?: "New chat",
                        selected = s.sessionId == chat.sessionId && env.nav.top == (if (contract) Route.Contracts else null),
                        running = chat.busy[s.sessionId] == true,
                        icon = if (contract) AppIcons.Terminal else null,
                        onClick = {
                            scope.launch { chat.openChat(s.sessionId) }
                            if (contract) env.nav.open(Route.Contracts) else env.nav.home()
                            onNavigate()
                        },
                        onMenu = { menuFor = s },
                    )
                }
            }
        }
        HDivider()
        // 4. Account row
        AccountRow(env) { accountMenu = true }
    }

    menuFor?.let { s ->
        ActionSheet({ menuFor = null }, listOf(SheetAction("Delete", AppIcons.Trash2, danger = true) { confirmDelete = s }), title = s.title?.take(60))
    }
    confirmDelete?.let { s ->
        ConfirmDialog(
            "Delete chat?", "This removes the conversation from this device. Transfers it made stay in Activity.", "Delete",
            onConfirm = {
                confirmDelete = null
                scope.launch {
                    if (!chat.deleteChat(s.sessionId)) env.toast.show("Stop the reply before deleting this chat", AppIcons.Info)
                    else env.toast.show("Chat deleted", AppIcons.Trash2)
                }
            },
            onDismiss = { confirmDelete = null }, danger = true,
        )
    }
    if (accountMenu) {
        val connected = env.wallet.account != null
        ActionSheet(
            { accountMenu = false },
            buildList {
                add(SheetAction("Settings", AppIcons.Settings) { env.nav.open(Route.Settings); onNavigate() })
                add(SheetAction("Activity", AppIcons.Activity) { env.nav.open(Route.Activity); onNavigate() })
                add(SheetAction("Theme", themeIcon(env.chat.prefs.themeMode)) { themeSheet = true })
                if (connected) add(SheetAction("Sign out", AppIcons.LogOut) { scope.launch { env.wallet.disconnect() }; env.toast.show("Wallet disconnected", AppIcons.LogOut) })
                else add(SheetAction("Connect wallet", AppIcons.Wallet) { onNavigate(); env.wallet.connect() })
            },
        )
    }
    if (themeSheet) AppSheet({ themeSheet = false }) {
        T("Theme", AppType.TitleM, modifier = Modifier.padding(bottom = 16.dp))
        ThemePicker(env.chat.prefs)
        Spacer(Modifier.height(8.dp))
    }
}

fun themeIcon(mode: ThemeMode) = when (mode) { ThemeMode.Light -> AppIcons.Sun; ThemeMode.Dark -> AppIcons.Moon; ThemeMode.System -> AppIcons.Monitor }

/** Light / Dark / System default; applies immediately. */
@Composable
fun ThemePicker(prefs: AppPrefs) =
    SegmentedControl(listOf(ThemeMode.Light, ThemeMode.Dark, ThemeMode.System), prefs.themeMode, { if (it == ThemeMode.System) "System" else it.label }, prefs::updateThemeMode)

@Composable
private fun SidebarAction(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, selected: Boolean = false, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().height(44.dp).clip(RoundedCornerShape(Radius.sm)).background(if (selected) App.colors.surface2 else App.colors.surface)
            .clickable(role = Role.Button, onClick = onClick).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AppIcon(icon, App.colors.text2, 20.dp)
        T(label, AppType.Label)
    }
}

/** Chat list item: 44 high (mobile), radius-sm, padding 12, one-line `label`. Long-press (or ⋯) opens the menu. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatListItem(
    title: String, selected: Boolean, running: Boolean, onClick: () -> Unit, onMenu: () -> Unit,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
) {
    val c = App.colors
    Row(
        Modifier.fillMaxWidth().height(44.dp).clip(RoundedCornerShape(Radius.sm)).background(if (selected) c.surface2 else c.surface)
            .combinedClickable(onClick = onClick, onLongClick = onMenu, role = Role.Button).semantics { this.selected = selected }
            .padding(start = 12.dp, end = 0.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        icon?.let { AppIcon(it, c.text2, 16.dp, description = "Smart contract chat") }
        T(title, AppType.Label, c.text, Modifier.weight(1f), maxLines = 1)
        if (running) Box(Modifier.size(8.dp).background(c.primary, CircleShape).semantics { contentDescription = "Reply in progress" })
        if (selected) IconBtn(AppIcons.Ellipsis, "Chat options", onMenu, size = 32.dp, iconSize = 18.dp, hit = 40.dp)
        else Spacer(Modifier.width(8.dp))
    }
}

/** Account row: 32 identicon, short address (`label`), network (`caption`). Tap opens the account menu. */
@Composable
private fun AccountRow(env: UiEnv, onClick: () -> Unit) {
    val c = App.colors
    val account = env.wallet.account
    Row(
        Modifier.fillMaxWidth().padding(8.dp).clip(RoundedCornerShape(Radius.sm)).clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 8.dp).semantics { contentDescription = "Account menu" },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Identicon(account?.address, 32.dp)
        Column(Modifier.weight(1f)) {
            T(account?.let { shortAddress(it.address) } ?: "No wallet connected", AppType.Label, maxLines = 1)
            val network = when {
                account == null -> env.wallet.unavailableReason?.let { "Wallet unavailable" } ?: "Tap to connect"
                env.wallet.pill == PillState.WrongNetwork -> "${chainName(account.chainId)} · unsupported"
                env.wallet.pill == PillState.Waiting -> "${chainName(account.chainId)} · waiting for wallet"
                else -> chainName(account.chainId)
            }
            T(network, AppType.Caption, if (env.wallet.pill == PillState.WrongNetwork) c.warning else c.text2, maxLines = 1)
        }
        AppIcon(AppIcons.Ellipsis, c.text2, 20.dp)
    }
}
