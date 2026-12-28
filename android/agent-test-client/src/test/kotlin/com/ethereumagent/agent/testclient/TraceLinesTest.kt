package com.ethereumagent.agent.testclient

import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.agent.core.ContextMessage
import com.ethereumagent.agent.testclient.ui.TraceKind
import org.junit.Assert.assertEquals
import org.junit.Test

class TraceLinesTest {
    @Test fun savedFirewallResultsAppearBeforeTheModelWithoutDuplicateRedaction() {
        val diagnostics = listOf(
            row(-2, AgentRoles.FIREWALL_REDACTION, "1 value(s) redacted"),
            row(-1, AgentRoles.FIREWALL_INJECTION, "HIGH_RISK"),
        )
        val exchange = listOf(row(0, AgentRoles.USER, "Send ETH"), row(1, AgentRoles.ASSISTANT, "Done"))

        val lines = traceLines(diagnostics + exchange)
        assertEquals(listOf(TraceKind.Firewall, TraceKind.Firewall, TraceKind.Model), lines.map { it.kind })
        assertEquals(listOf("firewall.redact", "firewall.prompt_injection", "model.call #1"), lines.map { it.title })
        assertEquals("HIGH_RISK", lines[1].detail)
        assertEquals(lines.take(2), traceLines(diagnostics))
    }

    @Test fun legacyTraceDisplaysRedactionFromTheSavedUserMessage() {
        val line = traceLines(listOf(row(0, AgentRoles.USER, "Send <Placeholder_val_1> ETH"))).single()
        assertEquals("firewall.redact", line.title)
        assertEquals("Send <Placeholder_val_1> ETH", line.detail)
    }

    private fun row(seq: Int, role: String, text: String) =
        ContextMessage(userId = "u", sessionId = "s", promptId = "p", seq = seq, role = role, content = text, createdAtMs = 1)

    @Test fun savedContractStagesMatchLiveTraceAndShowFailures() {
        val events = listOf(
            ContractTraceEvent(ContractStage.GENERATION, ContractTraceStatus.STARTED, timeMs = 10),
            ContractTraceEvent(ContractStage.GENERATION, ContractTraceStatus.PASSED, 125, timeMs = 20),
            ContractTraceEvent(ContractStage.COMPILATION, ContractTraceStatus.FAILED, 10, "1 compiler error(s)", 30),
            ContractTraceEvent(ContractStage.RETRY, ContractTraceStatus.INFO, detail = "Compilation repair requested", timeMs = 40),
        )
        val rows = events.mapIndexed { index, event ->
            row(Int.MIN_VALUE + index, CONTRACT_TRACE_ROLE, event.encode())
                .copy(toolName = event.stage.label, createdAtMs = event.timeMs)
        }

        assertEquals(events.map { it.line() }, traceLines(rows))
        assertEquals(TraceKind.Error, traceLines(rows)[2].kind)
        assertEquals("completed · 125 ms", traceLines(rows)[1].detail)
    }
}
