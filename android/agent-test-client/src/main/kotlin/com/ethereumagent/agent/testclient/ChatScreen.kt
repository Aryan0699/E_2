package com.ethereumagent.agent.testclient

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.agent.core.AgentTurnStatus
import com.ethereumagent.agent.core.ChatMessage
import com.ethereumagent.agent.core.ContextMessage
import com.ethereumagent.agent.testclient.ui.*
import com.ethereumagent.tools.core.StepOutcome
import java.math.BigInteger
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/**
 * The agent chat, or with [contracts] the Smart contracts tab: the same chat history and wallet flow, but turns come
 * from the Standard form instead of typed prompts, and no model is involved.
 */
@Composable
fun ChatTab(env: UiEnv, contracts: Boolean = false) {
    val chat = env.chat
    val c = App.colors
    val scope = rememberCoroutineScope()
    val wide = LocalWide.current
    LaunchedEffect(Unit) { chat.refresh(); chat.refreshHistory() }
    val session = chat.sessionId
    LaunchedEffect(session) { chat.refreshContract(session) }
    // A contract chat opened from history or restored on launch belongs in the Smart contracts tab.
    if (!contracts) LaunchedEffect(session, chat.contractSessions.size) { if (session in chat.contractSessions) env.nav.open(Route.Contracts) }
    val busy = chat.busy[session] == true
    val requests = chat.history.filter { it.sessionId == session }
    val color = recipientColors(c, chat.history, chat.live[session]?.plan?.steps?.map { it.to }.orEmpty())
    val composerFocus = remember { FocusRequester() }
    val listState = rememberLazyListState()
    val openedAt = remember(session) { System.currentTimeMillis() }
    val itemCount = chat.messages.size + (if (busy) 1 else 0)

    // Stick to the bottom while the user is there; stop following once they scroll up.
    var stick by remember(session) { mutableStateOf(true) }
    LaunchedEffect(listState) {
        snapshotFlow { listState.canScrollForward to listState.isScrollInProgress }.collect { (forward, scrolling) ->
            if (!forward) stick = true else if (scrolling && listState.lastScrolledBackward) stick = false
        }
    }
    LaunchedEffect(itemCount, requests.size, chat.phase[session], chat.live[session], session) {
        if (stick && itemCount > 0) listState.scrollToItem(itemCount - 1, Int.MAX_VALUE)
    }

    Column(Modifier.fillMaxSize().background(c.bg)) {
        TopBar(
            title = if (contracts) "Smart contracts" else if (chat.messages.isEmpty()) "New chat" else chat.title(session),
            subtitle = if (contracts && chat.messages.isNotEmpty()) chat.title(session) else null,
            onMenu = if (wide) null else ({ env.nav.drawerOpen = true }),
            scrolled = listState.canScrollBackward,
        ) {
            IconBtn(AppIcons.SquarePen, if (contracts) "New contract chat" else "New chat", { scope.launch { chat.newChat() } }, IconButtonStyle.Floating, size = 44.dp, iconSize = 20.dp, hit = 48.dp)
        }
        ChainSwitchBanner(env)
        if (contracts) chat.contractErrors[session]?.let { Centered(Modifier.padding(vertical = 4.dp)) { Banner(BannerTone.Error, it) } }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (contracts && chat.messages.isEmpty() && !busy) ContractEmptyState(Modifier.fillMaxSize())
            else if (chat.messages.isEmpty() && !busy) EmptyChat(env, Modifier.fillMaxSize()) { text -> chat.input = text; chat.send() }
            else LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp)) {
                val lastAssistant = chat.messages.lastOrNull { it.role == AgentRoles.ASSISTANT }
                itemsIndexed(chat.messages, key = { _, m -> m.id }) { index, message ->
                    val previous = chat.messages.getOrNull(index - 1)
                    // 24 between turns, 8 within one.
                    val gap = if (index == 0) 0.dp else if (message.role == AgentRoles.USER) 24.dp else 8.dp
                    Centered(Modifier.padding(top = gap)) {
                        AppearIn(new = message.createdAtMs >= openedAt) {
                            if (message.role == AgentRoles.USER) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                UserMessage(env, message, composerFocus)
                                // A turn cut short (e.g. the app was killed while the wallet was open) has no
                                // answer to hang its card on: show the transfer under the prompt instead.
                                val answered = chat.messages.any { it.role == AgentRoles.ASSISTANT && it.promptId == message.promptId }
                                if (!answered && !(busy && message == chat.messages.lastOrNull { it.role == AgentRoles.USER }))
                                    for (request in requests.filter { it.promptId == message.promptId }) ResultCard(env, request, color)
                            }
                            else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                val latest = message.id == lastAssistant?.id
                                AssistantMessage(env, message, firstOfRun = previous?.role != AgentRoles.ASSISTANT, latest = latest && !busy)
                                if (latest && !busy) TurnProblem(env, message)
                                for (request in requests.filter { it.promptId == message.promptId }) ResultCard(env, request, color)
                                for (build in chat.contractBuilds[session].orEmpty().filter { it.turnId == message.promptId }) ContractCard(chat, build, busy)
                            }
                        }
                    }
                }
                if (busy) item(key = "working") {
                    Centered(Modifier.padding(top = 8.dp)) {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (chat.messages.lastOrNull()?.role != AgentRoles.ASSISTANT) SanctmLogo(24.dp)
                            chat.live[session]?.let { WalletProgressCard(env, it, color) }
                            TypingIndicator(
                                chat.walletStatus[session]?.takeIf { chat.live[session] == null } ?: chat.phase[session] ?: "Working…",
                                Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            )
                            if (chat.prefs.advancedMode) chat.liveTrace[session]?.takeIf { it.isNotEmpty() }?.let { TracePanel(env, it, live = true) }
                        }
                    }
                }
            }
            // Jump to latest: shown only when scrolled up.
            androidx.compose.animation.AnimatedVisibility(
                listState.canScrollForward && itemCount > 0, Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
                enter = fadeIn(tween(Motion.FAST)), exit = fadeOut(tween(Motion.EXIT)),
            ) {
                Box(Modifier.elevation(Elevation.E2, CircleShape).background(if (c.isDark) c.surface2 else c.bg, CircleShape).border(1.dp, c.border, CircleShape)) {
                    IconBtn(AppIcons.ArrowDown, "Jump to latest", { stick = true; scope.launch { listState.animateScrollToItem(itemCount - 1); listState.scrollToItem(itemCount - 1, Int.MAX_VALUE) } }, iconSize = 20.dp, hit = 36.dp)
                }
            }
        }
        if (contracts) ContractComposer(chat, busy)
        else Composer(
            value = chat.input, onChange = { chat.input = it }, busy = busy, focus = composerFocus,
            send = { stick = true; chat.send() }, stop = { chat.stop() },
        )
    }
}

/** New messages fade in and rise 4 (`base`); fade only with reduced motion. Messages already there on open don't animate. */
@Composable
private fun AppearIn(new: Boolean, content: @Composable () -> Unit) {
    val reduced = LocalReducedMotion.current
    val progress = remember { Animatable(if (new) 0f else 1f) }
    LaunchedEffect(Unit) { progress.animateTo(1f, tween(Motion.BASE, easing = Motion.Standard)) }
    Box(Modifier.graphicsLayer {
        alpha = progress.value
        if (!reduced) translationY = (1f - progress.value) * 4.dp.toPx()
    }) { content() }
}

/** An execution is waiting for the wallet session to change network (blocks that chat's turn up to 2 minutes). */
@Composable
fun ChainSwitchBanner(env: UiEnv) {
    val pending = env.chat.chainSwitches.firstOrNull() ?: return
    Centered(Modifier.padding(vertical = 4.dp)) {
        Column {
            Banner(
                BannerTone.Warning, "Switch your wallet to ${chainName(pending.chainId)}",
                "Choose ${chainName(pending.chainId)} and return to the chat to continue the transfers in “${pending.chatTitle}”.",
                "Choose network", env.wallet.chooseNetwork,
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { TextLink("Cancel these transfers", pending::cancel, App.colors.text2) }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EmptyChat(env: UiEnv, modifier: Modifier, ask: (String) -> Unit) {
    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = Layout.gutter, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        SanctmLogo(40.dp)
        T("How can I help you today?", AppType.Display, align = TextAlign.Center)
        if (env.wallet.account == null) {
            T("Connect a wallet to check balances and send ETH. You approve every transfer in your wallet.", AppType.Body, App.colors.text2, align = TextAlign.Center, modifier = Modifier.widthIn(max = 420.dp))
            AppButton("Connect wallet", env.wallet.connect, variant = ButtonVariant.Secondary, fill = false, leading = AppIcons.Wallet, enabled = env.wallet.ready)
        }
        Spacer(Modifier.height(4.dp))
        FlowRow(
            Modifier.widthIn(max = 560.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (s in listOf("Check my balance", "Send ETH", "Recent activity")) AppChip(s, false, { ask(s) })
        }
    }
}

/** User message: right-aligned `surface` bubble, radius-lg, padding 12/16, max 80% of the column. Long-press: Copy, Edit. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun UserMessage(env: UiEnv, message: ChatMessage, composerFocus: FocusRequester) {
    var menu by remember { mutableStateOf(false) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val bubbleMax = maxWidth * 0.8f
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Box(
                Modifier.widthIn(max = bubbleMax).clip(RoundedCornerShape(Radius.lg)).background(App.colors.userBubble)
                    .combinedClickable(onClick = {}, onLongClick = { menu = true }).padding(horizontal = 16.dp, vertical = 12.dp),
            ) { T(message.content, AppType.BodyChat, App.colors.onPrimary) }
        }
    }
    if (menu) ActionSheet({ menu = false }, listOf(
        SheetAction("Copy", AppIcons.Copy) { env.copy("Message", message.content) },
        SheetAction("Edit", AppIcons.Pencil) { env.chat.input = message.content; runCatching { composerFocus.requestFocus() } },
    ))
}

/** Full-width assistant message with Markdown in `body-chat`. The Sanctm logo marks the first message of a run. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AssistantMessage(env: UiEnv, message: ChatMessage, firstOfRun: Boolean, latest: Boolean) {
    val chat = env.chat
    val scope = rememberCoroutineScope()
    val trace = chat.traces[message.promptId]
    val prompt = chat.messages.lastOrNull { it.role == AgentRoles.USER && it.promptId == message.promptId }?.content
    var menu by remember { mutableStateOf(false) }
    var select by remember { mutableStateOf(false) }
    val regenerate: (() -> Unit)? = prompt?.takeIf { chat.busy[chat.sessionId] != true }?.let { p -> { chat.input = p; chat.send() } }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (firstOfRun) SanctmLogo(24.dp)
        if (message.content.isNotBlank()) MarkdownText(
            message.content,
            Modifier.fillMaxWidth().combinedClickable(onClick = {}, onLongClick = { menu = true }, onClickLabel = null, onLongClickLabel = "Message options"),
        )
        // Action row: always visible on the latest message (mobile); long-press opens the sheet on any message.
        if (latest) Row(Modifier.offset(x = (-8).dp), horizontalArrangement = Arrangement.spacedBy(0.dp)) {
            CopyAction(env, message.content)
            regenerate?.let { IconBtn(AppIcons.RefreshCw, "Regenerate", it, size = 32.dp, iconSize = 16.dp, hit = 32.dp) }
            if (chat.prefs.advancedMode) IconBtn(AppIcons.Terminal, if (trace != null) "Hide trace" else "Show trace", { scope.launch { chat.toggleTrace(message.promptId) } }, size = 32.dp, iconSize = 16.dp, hit = 32.dp, tint = if (trace != null) App.colors.text else null)
        } else if (chat.prefs.advancedMode) TextLink(if (trace != null) "Hide trace" else "Trace", { scope.launch { chat.toggleTrace(message.promptId) } }, App.colors.text2, AppIcons.Terminal)
        trace?.let { TracePanel(env, traceLines(it), live = false) }
    }
    if (menu) ActionSheet({ menu = false }, buildList {
        add(SheetAction("Copy", AppIcons.Copy) { env.copy("Message", message.content) })
        add(SheetAction("Select text", AppIcons.Pencil) { select = true })
        regenerate?.let { add(SheetAction("Regenerate", AppIcons.RefreshCw, onClick = it)) }
    })
    if (select) AppSheet({ select = false }) {
        T("Select text", AppType.TitleM, modifier = Modifier.padding(bottom = 12.dp))
        Box(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) { SelectionContainer { T(message.content, AppType.BodyChat) } }
    }
}

/** Copy icon that turns into a check for 1.5s. */
@Composable
private fun CopyAction(env: UiEnv, text: String) {
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { kotlinx.coroutines.delay(1500); copied = false } }
    IconBtn(
        if (copied) AppIcons.Check else AppIcons.Copy, if (copied) "Copied" else "Copy",
        { env.copy("Message", text); copied = true }, size = 32.dp, iconSize = 16.dp, hit = 32.dp, tint = if (copied) App.colors.success else null,
    )
}

/** Recoverable failures of the last turn: an inline `caption` in `danger` with a retry icon. */
@Composable
private fun TurnProblem(env: UiEnv, message: ChatMessage) {
    val chat = env.chat
    val c = App.colors
    val prompt = chat.messages.lastOrNull { it.role == AgentRoles.USER && it.promptId == message.promptId }?.content
    val retry: (() -> Unit)? = prompt?.let { p -> { chat.input = p; chat.send() } }
    @Composable
    fun line(text: String, tone: Color, extra: @Composable RowScope.() -> Unit = {}) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            T(text, AppType.Caption, tone, Modifier.weight(1f, fill = false))
            extra()
        }
    }
    when (message.status) {
        AgentTurnStatus.FAILED -> {
            line("Couldn’t finish this request. Nothing new was sent.", c.danger) {
                retry?.let { IconBtn(AppIcons.RotateCcw, "Retry", it, size = 32.dp, iconSize = 16.dp, hit = 32.dp, tint = c.danger) }
            }
            TextLink("Check model settings", { env.nav.open(Route.Settings, Route.Model) }, c.text2, AppIcons.ChevronRight)
        }
        AgentTurnStatus.BLOCKED -> line("Stopped on this device: the firewall couldn’t check this message, so nothing was sent to the model.", c.danger) {
            retry?.let { TextLink("Try again", it, c.danger) }
        }
        AgentTurnStatus.CANCELLED -> line("Stopped. Anything not yet sent to your wallet was not sent.", c.text2)
        else -> {}
    }
}

/**
 * Composer: the chat column, 12 above the bottom safe area. `surface`, 1px `border`, radius-lg, e1, padding 8/8/8/12.
 * Starts at 52 and grows to 200, then scrolls. Return adds a new line; the button sends (stop while streaming).
 */
@Composable
private fun Composer(value: String, onChange: (String) -> Unit, busy: Boolean, focus: FocusRequester, send: () -> Unit, stop: () -> Unit) {
    val c = App.colors
    val haptic = LocalHapticFeedback.current
    val canSend = value.isNotBlank() && !busy
    Centered(Modifier.padding(top = 4.dp)) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            val shape = RoundedCornerShape(Radius.lg)
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).elevation(Elevation.E1, shape).background(c.surface, shape).border(1.dp, c.border, shape)
                    .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                BasicTextField(
                    value, onChange,
                    Modifier.weight(1f).heightIn(max = 200.dp).focusRequester(focus).semantics { contentDescription = "Message" },
                    textStyle = AppType.Input.copy(color = c.text), cursorBrush = SolidColor(c.primary),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    decorationBox = { inner ->
                        Box(Modifier.padding(vertical = 6.dp)) {
                            if (value.isEmpty()) T("Message", AppType.Input, c.text3, maxLines = 1)
                            inner()
                        }
                    },
                )
                // Send ↔ stop swap (`fast`).
                Crossfade(busy, animationSpec = tween(Motion.FAST), label = "send-stop") { streaming ->
                    if (streaming) IconBtn(AppIcons.StopFilled, "Stop", stop, IconButtonStyle.Primary, iconSize = 16.dp, hit = 36.dp)
                    else IconBtn(AppIcons.ArrowUp, "Send", { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); send() }, IconButtonStyle.Primary, enabled = canSend, hit = 36.dp)
                }
            }
            T("You approve every transaction", AppType.Caption, c.text2, Modifier.padding(top = 6.dp, bottom = 12.dp), align = TextAlign.Center)
        }
    }
}

// ------------------------------------------------------------------ transaction cards

/** The outcome of one transfer request, under the agent reply that produced it (spec: transaction card). */
@Composable
fun ResultCard(env: UiEnv, request: TransferRequest, color: (String) -> Color) {
    val c = App.colors
    val blockedOnly = request.steps.all { it.status == TxStatus.BLOCKED }
    val single = request.steps.singleOrNull()
    AppCard(gap = 4.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            T(if (blockedOnly) "Transfer plan" else if (request.steps.size > 1) "${request.steps.size} transfers" else "Transfer", AppType.Label, c.text2, Modifier.weight(1f))
            StatusChip(request.status)
        }
        T("${ethText(if (blockedOnly) request.requestedWei else request.sentWei)} ETH", AppType.Amount, if (blockedOnly) c.text3 else c.text, Modifier.padding(top = 4.dp))
        if (!blockedOnly && request.sentWei != request.requestedWei) T("of ${ethText(request.requestedWei)} ETH requested", AppType.Caption, c.text2)
        if (blockedOnly) T("Nothing was sent", AppType.Caption, c.text2)
        Spacer(Modifier.height(8.dp))
        if (single != null) {
            DetailRow("To") { Address(single.to) }
            DetailRow("Status") { T(stepDetail(single, 1), AppType.Caption, c.text, align = TextAlign.End, maxLines = 2) }
        } else {
            SplitBar(request.steps.map { SplitPart(color(it.to), it.valueWei.toDouble(), it.status.notExecuted) }, modifier = Modifier.padding(vertical = 6.dp))
            for (step in request.steps) StepRow(step, color(step.to), request.steps.size)
        }
        DetailRow("Network") { T(chainName(request.chainId), AppType.Body) }
        request.gasWei?.let { DetailRow("Fee") { T("${ethText(it, 6)} ETH", AppType.Numeric) } }
        DetailRow("Time") { T(clock(request.updatedAtMs), AppType.Numeric) }
        if (request.steps.any { it.status == TxStatus.UNCONFIRMED }) {
            T("If it was sent, it will be found on-chain and updated automatically.", AppType.Caption, c.text2, Modifier.padding(top = 4.dp))
            CheckStatusButton(env)
        } else Row(Modifier.padding(top = 8.dp)) {
            if (blockedOnly) AppButton("Review policies", { env.nav.open(Route.Settings, Route.Policies) }, variant = ButtonVariant.Secondary, small = true, fill = false)
            else AppButton("View details", { env.nav.open(Route.Activity, Route.TxDetail(request.id)) }, variant = ButtonVariant.Secondary, small = true, fill = false)
        }
    }
}

@Composable
fun CheckStatusButton(env: UiEnv) {
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }
    Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        AppButton("Check status", {
            checking = true
            scope.launch { val n = env.chat.checkStatus(); checking = false; env.toast.show(if (n > 0) "Updated $n transfer${if (n == 1) "" else "s"} from the chain" else "No change yet — try again in a minute", AppIcons.RotateCw) }
        }, Modifier.weight(1f), ButtonVariant.Secondary, loading = checking, leading = AppIcons.RotateCw)
        AppButton("Open wallet", env.wallet.openWalletApp, Modifier.weight(1f), ButtonVariant.Ghost, leading = AppIcons.Wallet)
    }
}

private fun stepDetail(step: HistoryStep, total: Int) = when (step.status) {
    TxStatus.SENT -> step.txHash?.let { "tx ${shortAddress(it)}" } ?: "Sent"
    TxStatus.AWAITING -> "Approve in your wallet"
    TxStatus.UNCONFIRMED -> "No answer from your wallet yet"
    TxStatus.BLOCKED, TxStatus.SIM_FAILED -> reasonText(step.code)
    TxStatus.REJECTED -> if (total > 1) "Step ${step.index} · not sent" else "Not sent"
    else -> reasonText(step.code)
}

@Composable
fun StepRow(step: HistoryStep, color: Color, total: Int, onClick: (() -> Unit)? = null) =
    TransferRow(color, shortAddress(step.to), stepDetail(step, total), "${ethText(step.valueWei)} ETH", step.status, step.status.notExecuted, onClick)

/** The wallet is being asked, step by step. */
@Composable
private fun WalletProgressCard(env: UiEnv, live: LiveExecution, color: (String) -> Color) {
    val plan = live.plan
    val c = App.colors
    val current = plan.steps.indexOfFirst { it.stepIndex in live.started && live.outcomes[it.stepIndex] == null }
    AppCard(gap = 4.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            T("Waiting for your wallet", AppType.Label, c.text2, Modifier.weight(1f)); StatusChip(TxStatus.AWAITING)
        }
        T("${ethText(plan.steps.fold(BigInteger.ZERO) { acc, s -> acc + BigInteger(s.value) })} ETH", AppType.Amount, modifier = Modifier.padding(top = 4.dp))
        T(if (current >= 0) "Transfer ${current + 1} of ${plan.steps.size} · ${chainName(plan.chainId)}" else "${chainName(plan.chainId)} · ${plan.steps.size} transfer${if (plan.steps.size == 1) "" else "s"}", AppType.Caption, c.text2)
        if (plan.steps.size > 1) SplitBar(plan.steps.map { SplitPart(color(it.to), it.value.toBigDecimal().toDouble()) }, modifier = Modifier.padding(top = 10.dp, bottom = 4.dp))
        for (step in plan.steps) {
            val outcome = live.outcomes[step.stepIndex]
            val (status, detail) = when {
                step.stepIndex !in live.started -> null to "Queued"
                outcome == null -> TxStatus.AWAITING to "Approve in your wallet"
                outcome is StepOutcome.Sent -> TxStatus.SENT to "tx ${shortAddress(outcome.txHash)}"
                outcome == StepOutcome.Rejected -> TxStatus.REJECTED to "Not sent"
                outcome is StepOutcome.Unconfirmed -> TxStatus.UNCONFIRMED to "No answer from your wallet"
                outcome == StepOutcome.Cancelled -> TxStatus.CANCELLED to "Stopped · not sent"
                else -> TxStatus.FAILED to "Not sent"
            }
            TransferRow(color(step.to), shortAddress(step.to), detail, "${ethText(BigInteger(step.value))} ETH", status, status == null || status.notExecuted)
        }
        Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("Open wallet", env.wallet.openWalletApp, leading = AppIcons.Wallet)
            AppButton("Stop", { env.chat.stop() }, variant = ButtonVariant.Secondary)
        }
    }
}

// ------------------------------------------------------------------ trace (advanced mode)

/** Persisted redacted context of a turn → trace rows (same format as live events). */
fun traceLines(rows: List<ContextMessage>): List<TraceLine> {
    var modelCalls = 0
    val hasRedactionResult = rows.any { it.role == AgentRoles.FIREWALL_REDACTION }
    return rows.flatMap { row ->
        when (row.role) {
            CONTRACT_TRACE_ROLE -> listOfNotNull(ContractTraceEvent.decode(row.toolName, row.content, row.createdAtMs)?.line())
            AgentRoles.FIREWALL_REDACTION, AgentRoles.FIREWALL_INJECTION ->
                listOf(TraceLine(TraceKind.Firewall, row.role, row.content.orEmpty(), row.createdAtMs))
            AgentRoles.USER -> if (hasRedactionResult) emptyList() else
                listOf(TraceLine(TraceKind.Firewall, AgentRoles.FIREWALL_REDACTION, row.content.orEmpty().take(400), row.createdAtMs))
            AgentRoles.ASSISTANT -> {
                modelCalls++
                val calls = row.toolCalls.map { TraceLine(TraceKind.Tool, "${it.name} …", it.arguments.take(400), row.createdAtMs) }
                listOf(TraceLine(TraceKind.Model, "model.call #$modelCalls", if (row.toolCalls.isEmpty()) "final answer · ${row.content.orEmpty().take(200)}" else "${row.toolCalls.size} tool call(s)", row.createdAtMs)) + calls
            }
            "tool" -> {
                val text = row.content.orEmpty()
                val failed = text.contains("\"error\"") || text.contains("\"success\":false")
                listOf(TraceLine(if (failed) TraceKind.Error else TraceKind.Tool, "${row.toolName ?: "tool"} ${if (failed) "✕" else "✓"}", text.take(400), row.createdAtMs))
            }
            else -> emptyList()
        }
    }
}

/** Trace panel styled like a code block: `surface-2`, radius-sm, `mono-block`. */
@Composable
private fun TracePanel(env: UiEnv, lines: List<TraceLine>, live: Boolean) {
    val c = App.colors
    Column(Modifier.fillMaxWidth().background(c.surface2, RoundedCornerShape(Radius.sm)).padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            T(if (live) "Live trace" else "Execution trace", AppType.Label, modifier = Modifier.weight(1f))
            Badge("redacted", icon = AppIcons.Lock, bg = c.surface3)
            IconBtn(AppIcons.Copy, "Copy trace", { env.copy("Trace", lines.joinToString("\n") { "${clock(it.timeMs)} ${it.title} ${it.detail}" }) }, size = 32.dp, iconSize = 16.dp, hit = 40.dp)
        }
        val fmt = remember { java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()) }
        Column(Modifier.padding(end = 12.dp, top = 4.dp)) {
            if (lines.isEmpty()) T("No trace recorded for this turn.", AppType.Caption, c.text2)
            lines.forEachIndexed { k, line -> TraceRow(line.kind, line.title, fmt.format(java.util.Date(line.timeMs)), line.detail, k == lines.lastIndex) }
        }
    }
}
