package com.ethereumagent.agent.testclient

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import com.ethereumagent.agent.testclient.ui.AppColors
import com.ethereumagent.agent.testclient.ui.PillState
import com.ethereumagent.agent.testclient.ui.ToastState
import com.ethereumagent.wallet.contract.WalletAccount
import com.ethereumagent.wallet.contract.WalletState
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

fun WalletState?.account(): WalletAccount? = when (this) {
    is WalletState.Connected -> account
    is WalletState.AwaitingWallet -> account
    is WalletState.Failed -> account
    else -> null
}

/** The wallet as the UI needs it: the Reown runtime, the session state and what the user can do with it. */
class WalletUi(
    val runtime: WalletRuntime,
    val state: WalletState?,
    /** Opens the Reown AppKit connect modal (no-op until AppKit is ready). */
    val connect: () -> Unit,
    /** Opens AppKit's network chooser. */
    val chooseNetwork: () -> Unit,
    val openWalletApp: () -> Unit,
    val disconnect: suspend () -> Unit,
) {
    val ready get() = runtime is WalletRuntime.Ready
    val account get() = state.account()
    val supportedChain get() = account?.chainId?.let { it in CHAIN_NAMES } ?: false

    val pill: PillState get() = when {
        account == null -> PillState.Disconnected
        state is WalletState.AwaitingWallet -> PillState.Waiting
        !supportedChain -> PillState.WrongNetwork
        else -> PillState.Connected
    }
    val pillNetwork get() = account?.let { chainName(it.chainId) } ?: "Connect wallet"

    /** Why the wallet can't be used, for banners; null when it can. */
    val unavailableReason: String? get() = when (runtime) {
        WalletRuntime.ConfigurationMissing -> "Wallet connection isn’t configured in this build (REOWN_PROJECT_ID is missing in local.properties)."
        WalletRuntime.Initializing -> "Starting the wallet connection…"
        is WalletRuntime.Failed -> runtime.message
        is WalletRuntime.Ready -> null
    }
}

@Composable
fun rememberWalletUi(app: AgentChatApplication, runtime: WalletRuntime, connect: () -> Unit, chooseNetwork: () -> Unit): WalletUi {
    val ready = runtime as? WalletRuntime.Ready
    val state = ready?.connector?.state?.collectAsState()?.value
    return WalletUi(runtime, state, connect, chooseNetwork, openWalletApp = { app.openWallet() }, disconnect = { ready?.connector?.disconnect() })
}

/** Screens pushed above the chat (the root). */
sealed interface Route {
    data class TxDetail(val id: String) : Route
    data object Activity : Route
    data object Settings : Route
    data object General : Route
    data object Model : Route
    data object Networks : Route
    data object Wallet : Route
    data object Policies : Route
    data object PolicyEdit : Route
    data object Data : Route
    data object Contracts : Route
}

/** App-level navigation, hoisted above the wallet host so it survives AppKit becoming ready. Chat is always the root. */
class NavState {
    val stack = mutableStateListOf<Route>()
    val top: Route? get() = stack.lastOrNull()
    /** Drawer requests from screens (the drawer state itself lives in the shell). */
    var drawerOpen by mutableStateOf(false)
    fun push(route: Route) { drawerOpen = false; stack.add(route) }
    fun pop() { stack.removeLastOrNull() }
    /** Back to the chat, closing every pushed screen. */
    fun home() { drawerOpen = false; stack.clear() }
    /** Opens [route] directly above the chat (e.g. from a card in the chat), replacing whatever was pushed. */
    fun open(vararg routes: Route) { drawerOpen = false; stack.clear(); stack.addAll(routes) }
}

class UiEnv(val chat: ChatController, val wallet: WalletUi, val nav: NavState, val toast: ToastState, val context: Context) {
    fun copy(label: String, text: String) {
        (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text))
        toast.show("$label copied", com.ethereumagent.agent.testclient.ui.AppIcons.Copy)
    }
    fun open(url: String) {
        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }
}

/** Stable colour per recipient (first appearance in history), extended by [extra] addresses in order. */
fun recipientColors(colors: AppColors, history: List<TransferRequest>, extra: List<String> = emptyList()): (String) -> Color {
    val index = recipientIndex(history).toMutableMap()
    for (address in extra) index.getOrPut(address.lowercase()) { index.size }
    return { address -> colors.recipient(index[address.lowercase()] ?: index.size) }
}

// ------------------------------------------------------------------ time

private fun sameDay(a: Calendar, b: Calendar) = a.get(Calendar.YEAR) == b.get(Calendar.YEAR) && a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)

fun clock(ms: Long): String = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(ms))

/** "Today", "Yesterday" or "Nov 25". */
fun dayLabel(ms: Long): String {
    val then = Calendar.getInstance().apply { timeInMillis = ms }
    val now = Calendar.getInstance()
    val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
    return when {
        sameDay(then, now) -> "Today"
        sameDay(then, yesterday) -> "Yesterday"
        else -> SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(ms))
    }
}

fun whenLabel(ms: Long) = "${dayLabel(ms)} ${clock(ms)}"

/** Sidebar group heading for a chat's last activity: Today, Yesterday, Previous 7 days, Older. */
fun historyGroup(ms: Long, now: Long = System.currentTimeMillis()): String {
    val then = Calendar.getInstance().apply { timeInMillis = ms }
    val today = Calendar.getInstance().apply { timeInMillis = now }
    val yesterday = Calendar.getInstance().apply { timeInMillis = now; add(Calendar.DAY_OF_YEAR, -1) }
    val weekAgo = Calendar.getInstance().apply {
        timeInMillis = now; add(Calendar.DAY_OF_YEAR, -7)
        set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
    }
    return when {
        sameDay(then, today) || ms > now -> "Today"
        sameDay(then, yesterday) -> "Yesterday"
        ms >= weekAgo.timeInMillis -> "Previous 7 days"
        else -> "Older"
    }
}
