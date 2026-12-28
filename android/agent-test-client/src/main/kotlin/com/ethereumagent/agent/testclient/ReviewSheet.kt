package com.ethereumagent.agent.testclient

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.testclient.ui.*
import com.ethereumagent.tools.core.ContractOperation
import com.ethereumagent.tools.core.reviewJson
import java.math.BigInteger

/**
 * The blocking in-app review (TransactionExecutionPort.review) — the app's main money moment: large amount,
 * full-width Confirm. Real recipients, amounts, gas and simulated balance; skipped transfers keep their original
 * step numbers and say why. Back and outside taps are disabled: the only ways out are Cancel and Confirm.
 */
@Composable
fun ReviewSheet(review: PendingReview, queued: Int, color: (String) -> Color, advanced: Boolean) {
    val plan = review.plan
    val contract = plan.steps.singleOrNull()?.contract
    val deploying = plan.steps.any { it.deployment != null }
    val heading = if (deploying) "Review contract deployment" else when (contract?.operation) {
        ContractOperation.SWAP -> "Review swap"
        ContractOperation.APPROVAL -> "Review token approval"
        ContractOperation.REVOCATION -> "Review allowance revocation"
        null -> "Review ${plan.steps.size} transfer${if (plan.steps.size == 1) "" else "s"}"
    }
    val c = App.colors
    val haptic = LocalHapticFeedback.current
    var showJson by remember(plan.ticketId) { mutableStateOf(false) }
    AppSheet(onDismiss = {}, dismissible = false) {
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                T(heading, AppType.TitleM, modifier = Modifier.weight(1f))
                StatusChip(TxStatus.READY)
            }
            val total = plan.steps.fold(BigInteger.ZERO) { acc, s -> acc + BigInteger(s.value) }
            val amountText = when (contract?.operation) {
                ContractOperation.SWAP -> "${contract.amount} ${contract.inputSymbol} → ${contract.outputSymbol}"
                ContractOperation.APPROVAL -> "${contract.amount} ${contract.token}"
                ContractOperation.REVOCATION -> contract.token
                null -> "${ethText(total)} ETH"
            }
            T(amountText, AppType.Amount, modifier = Modifier.padding(top = 4.dp))
            T("Chat “${review.chatTitle}”", AppType.Caption, c.text2)
            Spacer(Modifier.height(4.dp))
            DetailRow("From") { Address(plan.from) }
            DetailRow("Network") { T(chainName(plan.chainId), AppType.Body) }
            DetailRow("Est. fee") { T("${ethText(plan.estimatedGasCost, 6)} ETH", AppType.Numeric) }
            HDivider(Modifier.padding(vertical = 4.dp))
            if (review.contractDetails.isNotEmpty()) {
                T("Contract findings and tests", AppType.TitleM)
                review.contractDetails.forEach { T(it, AppType.Body) }
                HDivider(Modifier.padding(vertical = 4.dp))
            }
            if (contract != null) {
                DetailRow("Uniswap router") { Address(contract.spender) }
                if (contract.operation == ContractOperation.SWAP) {
                    KV("Quoted output", "${contract.quotedOutput} ${contract.outputSymbol}")
                    KV("Minimum output", "${contract.minimumOutput} ${contract.outputSymbol}")
                    KV(if (contract.priceQuote) "Fresh pool quote" else "Simulated output", "${contract.simulatedOutput} ${contract.outputSymbol}")
                    KV("Slippage", "${contract.slippagePercent}% · limit ${contract.limitPercent}%")
                    if (contract.revertReason != null) {
                        Banner(BannerTone.Warning, "Simulation predicts a revert",
                            "${reasonText(contract.revertReason)}. Sending can cost up to ${ethText(contract.maxGasWei, 8)} ETH in gas.")
                    }
                } else {
                    DetailRow("Token contract") { Address(plan.steps.single().to) }
                    if (contract.operation == ContractOperation.REVOCATION) KV("New allowance", "0 ${contract.token}")
                }
                plan.steps.single().warning?.let { Banner(BannerTone.Warning, "Possible duplicate", it) }
            } else {
                val passing = plan.steps.associateBy { it.stepIndex }
                val skipped = plan.skippedSteps.associateBy { it.step.stepIndex }
                val order = (passing.keys + skipped.keys).sorted()
                if (order.size > 1) SplitBar(order.map { i ->
                    passing[i]?.let { SplitPart(color(it.to), it.value.toBigDecimal().toDouble()) }
                        ?: skipped.getValue(i).step.let { SplitPart(color(it.to), it.value.toBigDecimal().toDouble(), dashed = true) }
                }, modifier = Modifier.padding(vertical = 4.dp))
                Column {
                    for (index in order) {
                        val step = passing[index]
                        if (step != null) {
                            TransferRow(color(step.to), shortAddress(step.to), "$index · gas ≈ ${ethText(step.estimatedGasCost, 6)} ETH", "${ethText(BigInteger(step.value))} ETH", fullAddress = step.to)
                            // An agent-built contract call: show exactly what the calldata encodes.
                            step.call?.let { call ->
                                Column(Modifier.padding(start = 24.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    T("Contract call · ${call.signature}", AppType.Caption, c.text2)
                                    call.parameters.forEachIndexed { i, value -> T("  ${i + 1}. $value", AppType.MonoBlock, c.text2) }
                                }
                            }
                            step.warning?.let { Banner(BannerTone.Warning, "Possible duplicate", it) }
                        } else {
                            val entry = skipped.getValue(index)
                            TransferRow(
                                color(entry.step.to), shortAddress(entry.step.to), "$index · skipped — ${reasonText(entry.decision.reasonCode).lowercase()}",
                                "${ethText(BigInteger(entry.step.value))} ETH",
                                if (entry.decision.status == com.ethereumagent.tools.core.ExecutionStepStatus.POLICY_VIOLATED) TxStatus.BLOCKED else TxStatus.SIM_FAILED, muted = true,
                            )
                        }
                    }
                }
            }
            HDivider(Modifier.padding(vertical = 4.dp))
            KV("Simulated balance", "${ethText(plan.balanceBefore)} → ${ethText(plan.balanceAfter)} ETH")
            KV("Simulated at", "block ${plan.blockNumber}")
            Row(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AppIcon(AppIcons.Info, c.text2, 16.dp)
                T(if (contract == null) "Your wallet asks you to approve each transfer in turn. Rejecting one cancels the rest."
                    else "Your wallet will ask you to confirm this transaction.", AppType.Caption, c.text2)
            }
            if (queued > 0) T("$queued more review${if (queued == 1) "" else "s"} waiting from other chats", AppType.Caption, c.text2)
            if (advanced) {
                TextLink(if (showJson) "Hide review JSON" else "Show review JSON", { showJson = !showJson }, c.text2)
                if (showJson) SelectionContainer { T(plan.reviewJson().toString(), AppType.MonoBlock, c.text2) }
            }
        }
        // Money moment: full-width Confirm (Primary, 44) with Cancel below on mobile.
        Column(Modifier.padding(top = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val reverting = contract?.revertReason != null
            AppButton(
                if (reverting) "Send anyway" else "Confirm",
                { haptic.performHapticFeedback(HapticFeedbackType.LongPress); review.confirm() },
                variant = if (reverting) ButtonVariant.Danger else ButtonVariant.Primary,
            )
            AppButton("Cancel", review::cancel, variant = ButtonVariant.Secondary)
        }
    }
}
