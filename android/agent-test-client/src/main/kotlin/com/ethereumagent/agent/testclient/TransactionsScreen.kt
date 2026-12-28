package com.ethereumagent.agent.testclient

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.testclient.ui.*
import java.math.BigInteger
import kotlinx.coroutines.launch

private const val DAY_MS = 24 * 60 * 60 * 1000L

// ------------------------------------------------------------------ activity list

@Composable
fun ActivityScreen(env: UiEnv) {
    val chat = env.chat
    var filter by rememberSaveable { mutableStateOf(HistoryFilter.All) }
    var days by rememberSaveable { mutableIntStateOf(30) }
    var recipient by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { chat.refreshHistory(); if (chat.sessions.isEmpty()) chat.refresh() }
    val colors = recipientColors(App.colors, chat.history)
    val scroll = rememberScrollState()
    Column(Modifier.fillMaxSize().background(App.colors.bg)) {
        TopBar("Activity", onBack = env.nav::pop, scrolled = scroll.value > 0) {
            val scope = rememberCoroutineScope()
            IconBtn(AppIcons.RotateCw, "Refresh status", {
                scope.launch { val n = chat.checkStatus(); env.toast.show(if (n > 0) "Updated $n transfer${if (n == 1) "" else "s"}" else "History is up to date", AppIcons.RotateCw) }
            })
        }
        Centered(Modifier.weight(1f).verticalScroll(scroll), max = Layout.contentMaxWidth) { Column(Modifier.padding(top = 8.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            when {
                chat.historyLoad == HistoryLoad.Loading && chat.history.isEmpty() -> Column { repeat(3) { SkeletonRow() } }
                chat.historyLoad == HistoryLoad.Failed && chat.history.isEmpty() ->
                    Banner(BannerTone.Error, "Couldn’t load your history", "Your records are safe on this device. Try again.", "Retry", chat::refreshHistory)
                chat.history.isEmpty() -> EmptyHistory { env.nav.home() }
                else -> {
                    WhereEthWent(chat.history, days, { days = it }, colors) { recipient = it }
                    ChipRow { for (f in HistoryFilter.entries) AppChip(f.label, f == filter, { filter = f }) }
                    val shown = chat.history.filter { it.matches(filter) }
                    if (shown.isEmpty()) T("No transfer requests match “${filter.label}”.", AppType.Caption, App.colors.text2, Modifier.padding(vertical = 12.dp))
                    Column {
                        shown.groupBy { dayLabel(it.createdAtMs) }.forEach { (day, items) ->
                            Overline(day, Modifier.padding(top = 8.dp))
                            for (request in items) RequestRow(env, request, colors)
                        }
                    }
                }
            }
        } }
    }
    recipient?.let { RecipientSheet(env, it, null, colors) { recipient = null } }
}

@Composable
private fun EmptyHistory(goToChat: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(vertical = 48.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Tile(AppIcons.Activity, 48.dp, 24.dp, fill = App.colors.primarySubtle, tint = App.colors.primaryText, shape = CircleShape)
        T("No transfers yet", AppType.TitleM)
        T("Ask in chat to send your first transfer. Approved and rejected requests show up here.", AppType.Body, App.colors.text2, align = TextAlign.Center)
        Spacer(Modifier.height(4.dp))
        AppButton("Go to chat", goToChat, variant = ButtonVariant.Secondary, fill = false)
    }
}

@Composable
private fun RequestRow(env: UiEnv, request: TransferRequest, color: (String) -> Color) {
    val notSent = App.colors.notSent
    val sent = request.sentWei
    TxnRow(
        bars = request.steps.map { if (it.status.notExecuted) notSent else color(it.to) },
        title = request.contractLabel ?: "${request.steps.size} transfer${if (request.steps.size == 1) "" else "s"}",
        subtitle = "${chainName(request.chainId)} · ${clock(request.createdAtMs)} · ${env.chat.title(request.sessionId)}",
        amount = "${ethText(if (sent.signum() > 0) sent else request.requestedWei)} ETH",
        status = request.status, muted = sent.signum() == 0,
    ) { env.nav.push(Route.TxDetail(request.id)) }
}

/** Aggregate "where your ETH went" over 7 or 30 days: one colour per recipient, dashed grey = not executed. */
@Composable
private fun WhereEthWent(history: List<TransferRequest>, days: Int, setDays: (Int) -> Unit, color: (String) -> Color, openRecipient: (String) -> Unit) {
    val since = System.currentTimeMillis() - days * DAY_MS
    val steps = history.filter { it.createdAtMs >= since }.flatMap { it.steps }
    val byRecipient = steps.filter { it.status == TxStatus.SENT }.groupBy { it.to.lowercase() }
        .mapValues { (_, s) -> s.sumOf { it.valueWei } }.entries.sortedByDescending { it.value }
    val sent = byRecipient.fold(BigInteger.ZERO) { a, e -> a + e.value }
    val notExecuted = steps.filter { it.status.notExecuted }.sumOf { it.valueWei }
    val unknown = steps.filter { it.status == TxStatus.UNCONFIRMED || it.status == TxStatus.AWAITING }.sumOf { it.valueWei }
    val top = byRecipient.take(5)
    val other = byRecipient.drop(5).fold(BigInteger.ZERO) { a, e -> a + e.value }
    AppCard(gap = 10.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            T("Where ETH went", AppType.TitleM, modifier = Modifier.weight(1f))
            AppChip("7d", days == 7, { setDays(7) }); AppChip("30d", days == 30, { setDays(30) })
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            T("${ethText(sent)} ETH", AppType.Amount); T("sent", AppType.Caption, App.colors.text2, Modifier.padding(bottom = 6.dp))
        }
        if (notExecuted.signum() > 0) T("${ethText(notExecuted)} ETH requested but not executed (rejected, blocked, failed or cancelled)", AppType.Caption, App.colors.text2)
        if (unknown.signum() > 0) T("${ethText(unknown)} ETH waiting on your wallet or the chain", AppType.Caption, App.colors.warning)
        val parts = top.map { SplitPart(color(it.key), it.value.toDouble()) } +
            listOfNotNull(other.takeIf { it.signum() > 0 }?.let { SplitPart(App.colors.text3, it.toDouble()) },
                notExecuted.takeIf { it.signum() > 0 }?.let { SplitPart(App.colors.notSent, it.toDouble(), dashed = true) })
        SplitBar(parts, 8.dp)
        Column {
            if (top.isEmpty() && notExecuted.signum() == 0) T("Nothing in the last $days days.", AppType.Caption, App.colors.text2)
            val total = sent.toDouble().takeIf { it > 0 } ?: 1.0
            for ((address, value) in top) LegendItem(color(address), shortAddress(address), "${(value.toDouble() * 100 / total).toInt()}%", "${ethText(value)} ETH") { openRecipient(address) }
            if (other.signum() > 0) LegendItem(App.colors.text3, "${byRecipient.size - 5} other addresses", "${(other.toDouble() * 100 / total).toInt()}%", "${ethText(other)} ETH")
            if (notExecuted.signum() > 0) LegendItem(null, "Not executed", "—", "${ethText(notExecuted)} ETH")
        }
    }
}

// ------------------------------------------------------------------ 04.2 detail

@Composable
fun TransactionDetail(env: UiEnv, id: String) {
    val chat = env.chat
    val request = chat.history.firstOrNull { it.id == id }
    val scope = rememberCoroutineScope()
    var reviewing by remember(id) { mutableStateOf(false) }
    var recipient by remember { mutableStateOf<String?>(null) }
    val colors = recipientColors(App.colors, chat.history)
    val scroll = rememberScrollState()
    Column(Modifier.fillMaxSize().background(App.colors.bg)) {
        TopBar(request?.contractLabel ?: "Transfer request", onBack = env.nav::pop, scrolled = scroll.value > 0) {
            val firstTx = request?.steps?.firstOrNull { it.txHash != null }
            if (request != null) IconBtn(AppIcons.External, "Open in explorer", {
                env.open(firstTx?.txHash?.let { explorerTx(request.chainId, it) } ?: explorerAddress(request.chainId, request.from))
            })
        }
        if (request == null) {
            Column(Modifier.padding(Layout.gutter)) {
                if (chat.historyLoad == HistoryLoad.Loading) repeat(3) { SkeletonRow() }
                else Banner(BannerTone.Error, "This request isn’t available", "It may still be loading. Go back and try again.", "Retry", chat::refreshHistory)
            }
            return@Column
        }
        Centered(Modifier.weight(1f).verticalScroll(scroll), max = Layout.contentMaxWidth) { Column(Modifier.padding(top = 8.dp, bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusChip(request.status)
                if (request.contractLabel == null) {
                    Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        T("${ethText(request.sentWei)} ETH", AppType.Amount)
                        T("of ${ethText(request.requestedWei)} ETH sent", AppType.Caption, App.colors.text2, Modifier.padding(bottom = 6.dp))
                    }
                } else {
                    T(request.contractLabel, AppType.Amount)
                    request.slippageDetail?.let { KV("Simulated slippage", it) }
                    when (request.steps.singleOrNull()?.chainStatus) {
                        "confirmed" -> T("Confirmed on-chain", AppType.Caption, App.colors.success)
                        "reverted" -> T("Reverted on-chain", AppType.Caption, App.colors.danger)
                    }
                }
                T("${chainName(request.chainId)} · ${whenLabel(request.createdAtMs)} · chat “${chat.title(request.sessionId)}” · ${request.steps.size} transfer${if (request.steps.size == 1) "" else "s"}", AppType.Caption, App.colors.text2)
            }
            if (request.status == TxStatus.READY && request.contractLabel != null) {
                AppButton("Review swap", {
                    reviewing = true
                    scope.launch {
                        try { chat.reviewSavedSwap(request) }
                        catch (e: kotlinx.coroutines.CancellationException) { throw e }
                        catch (_: Exception) { env.toast.show("Swap ticket is unavailable") }
                        finally { reviewing = false }
                    }
                }, enabled = chat.busy[request.sessionId] != true, loading = reviewing)
            }
            if (request.contractLabel == null) AppCard(gap = 12.dp) {
                T("Where it went", AppType.TitleM)
                T("Line width = ETH sent · dashed = did not execute · tap a recipient", AppType.Caption, App.colors.text2)
                FlowGraph(request, colors) { recipient = it }
            }
            AppCard(gap = 0.dp) {
                T("Breakdown", AppType.TitleM)
                for (step in request.steps) StepRow(step, colors(step.to), request.steps.size) { recipient = step.to }
            }
            if (request.steps.any { it.status == TxStatus.UNCONFIRMED || it.status == TxStatus.AWAITING }) {
                Banner(BannerTone.Warning, "Waiting on your wallet or the chain", "No definite answer came back for some transfers. They’re checked on-chain automatically; you can also check now.")
                CheckStatusButton(env)
            }
            AppCard(gap = 10.dp) {
                T("Details", AppType.TitleM)
                KV("Network", "${chainName(request.chainId)} · ${request.chainId}")
                DetailRow("From") { Address(request.from) }
                request.blockNumber?.let { KV("Simulated at", "block $it") }
                if (request.balanceBefore != null) KV("Simulated balance", "${ethText(request.balanceBefore)} → ${ethText(request.balanceAfter)} ETH")
                request.gasWei?.let { KV("Estimated gas", "${ethText(it, 6)} ETH") }
                val blocked = request.steps.count { it.status == TxStatus.BLOCKED }
                KV("Policy check", request.policyRevision?.let { "rev $it · ${request.steps.size - blocked} passed · $blocked blocked" } ?: "No policy set")
                request.ticketId?.let { KV("Ticket", it.take(15) + "…", mono = true) }
            }
            if (request.steps.any { it.status == TxStatus.SENT && it.chainStatus != "confirmed" }) {
                val tx = request.steps.first { it.txHash != null }.txHash
                Banner(BannerTone.Info, "Sent isn’t the same as confirmed", "Your wallet submitted these to ${chainName(request.chainId)}. Check the explorer for confirmations.",
                    if (tx != null) "Open in Etherscan" else null, { if (tx != null) env.open(explorerTx(request.chainId, tx)) })
            }
        } }
    }
    recipient?.let { RecipientSheet(env, it, request, colors) { recipient = null } }
}

/** Source → recipients. Width = ETH actually sent, colour = recipient, thin dashed grey = did not execute. */
@Composable
private fun FlowGraph(request: TransferRequest, color: (String) -> Color, open: (String) -> Unit) {
    val c = App.colors
    // One node per transfer, in step order (the same recipient can appear twice).
    val rows = request.steps
    val rowH = 60.dp
    val maxSent = rows.filter { it.status == TxStatus.SENT }.maxOfOrNull { it.valueWei }?.toDouble()?.takeIf { it > 0 } ?: 1.0
    val nodeX = 140.dp
    val sourceW = 64.dp
    Box(Modifier.fillMaxWidth().height(rowH * rows.size + 4.dp).semantics { contentDescription = "Flow graph of ${rows.size} transfers" }) {
        Canvas(Modifier.matchParentSize()) {
            val x1 = sourceW.toPx() + 2.dp.toPx(); val y1 = size.height / 2
            rows.forEachIndexed { i, step ->
                val y2 = (4.dp + rowH * i + 14.dp).toPx(); val x2 = (nodeX - 6.dp).toPx()
                val sent = step.status == TxStatus.SENT
                val width = if (sent) (1.5 + 5 * step.valueWei.toDouble() / maxSent).dp.toPx() else 1.5.dp.toPx()
                val path = Path().apply {
                    moveTo(x1, y1); cubicTo(x1 + 48.dp.toPx(), y1, x2 - 48.dp.toPx(), y2, x2, y2)
                    moveTo(x2 - 7.dp.toPx(), y2 - 5.dp.toPx()); lineTo(x2, y2); lineTo(x2 - 7.dp.toPx(), y2 + 5.dp.toPx())
                }
                val dash = if (sent) null else PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 4.dp.toPx()))
                drawPath(path, if (sent) color(step.to) else c.notSent, style = Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round, pathEffect = dash))
            }
        }
        Column(
            Modifier.align(Alignment.CenterStart).width(sourceW).background(c.primarySubtle, RoundedCornerShape(Radius.md)).padding(horizontal = 12.dp, vertical = 10.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp),
        ) { AppIcon(AppIcons.Wallet, c.primaryText, 18.dp); T("You", AppType.Label, c.primaryText) }
        rows.forEachIndexed { i, step ->
            val sent = step.status == TxStatus.SENT
            val recipient = color(step.to)
            Column(Modifier.offset(x = nodeX, y = 4.dp + rowH * i), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    Modifier.clip(CircleShape).clickable { open(step.to) }.background(c.bg, CircleShape)
                        .then(if (sent) Modifier.border(1.5.dp, recipient, CircleShape) else Modifier.dashedOutline(c.notSent, 14.dp, 1.5.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(8.dp).background(recipient, CircleShape))
                    T(shortAddress(step.to), AppType.MonoBlock, if (sent) c.text else c.text2)
                }
                T("${ethText(step.valueWei)} ETH · ${when (step.status) { TxStatus.SENT -> "Sent"; TxStatus.REJECTED -> "Rejected"; TxStatus.BLOCKED -> "Blocked"; else -> step.status.label }}",
                    AppType.Caption, if (sent) c.text else c.text3, Modifier.padding(start = 2.dp))
            }
        }
    }
}

// ------------------------------------------------------------------ 04.3 recipient

@Composable
private fun RecipientSheet(env: UiEnv, address: String, request: TransferRequest?, color: (String) -> Color, onDismiss: () -> Unit) {
    val chat = env.chat
    val all = chat.history.flatMap { r -> r.steps.filter { it.to.equals(address, true) }.map { r to it } }.sortedByDescending { it.first.createdAtMs }
    val since = System.currentTimeMillis() - 30 * DAY_MS
    val sent30 = all.filter { it.first.createdAtMs >= since && it.second.status == TxStatus.SENT }
    val chainId = request?.chainId ?: all.firstOrNull()?.first?.chainId ?: SEPOLIA
    AppSheet(onDismiss) {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.size(14.dp).background(color(address), RoundedCornerShape(4.dp)))
                T("Recipient", AppType.TitleM, modifier = Modifier.weight(1f))
                IconBtn(AppIcons.X, "Close", onDismiss)
            }
            SelectionContainer { T(address, AppType.Mono) }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                AppButton("Copy", { env.copy("Address", address) }, Modifier.weight(1f), ButtonVariant.Secondary, leading = AppIcons.Copy)
                AppButton("Explorer", { env.open(explorerAddress(chainId, address)) }, Modifier.weight(1f), ButtonVariant.Secondary, leading = AppIcons.External)
            }
            HDivider()
            request?.steps?.filter { it.to.equals(address, true) }?.forEach { KV("In this request", "${ethText(it.valueWei)} ETH · ${it.status.label}") }
            KV("Sent here · 30 days", "${ethText(sent30.sumOf { it.second.valueWei })} ETH · ${sent30.size} transfer${if (sent30.size == 1) "" else "s"}")
            Column {
                for ((r, step) in all.take(20)) TransferRow(
                    color(address), "${dayLabel(r.createdAtMs)} · ${chainName(r.chainId)}",
                    step.txHash?.let { "tx ${shortAddress(it)}" } ?: reasonText(step.code), "${ethText(step.valueWei)} ETH", step.status, step.status.notExecuted,
                )
            }
        }
    }
}
