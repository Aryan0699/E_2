package com.ethereumagent.agent.core

import org.junit.Assert.*
import org.junit.Test

class ContextAssemblerTest {
    private var id = 0L

    private fun row(prompt: String, seq: Int, role: String, content: String?, calls: List<LlmToolCall> = emptyList(), callId: String? = null) =
        ContextMessage(++id, "u", "s", prompt, seq, role, content, calls, callId, callId?.let { "fiat_fetch" }, 0)

    /** user → assistant(tool call) → tool → assistant answer */
    private fun toolPrompt(name: String, answer: String = "answer $name") = listOf(
        row(name, 0, AgentRoles.USER, "question $name"),
        row(name, 1, AgentRoles.ASSISTANT, null, listOf(LlmToolCall("$name-c", "fiat_fetch", "{}"))),
        row(name, 2, AgentRoles.TOOL, "{\"ok\":true}", callId = "$name-c"),
        row(name, 3, AgentRoles.ASSISTANT, answer),
    )

    @Test fun newestPromptsKeepTracesOlderOnesAreCompacted() {
        val rows = (1..5).flatMap { toolPrompt("p$it") }
        val messages = ContextAssembler(AgentConfig(fullTracePrompts = 2)).assemble(rows)
        // p1..p3 compact (2 messages each), p4..p5 full (4 messages each)
        assertEquals(3 * 2 + 2 * 4, messages.size)
        assertEquals(listOf("question p1", "answer p1"), messages.take(2).map { it.content })
        assertEquals(AgentRoles.TOOL, messages[messages.size - 2].role)
        assertNoOrphanToolMessages(messages)
    }

    @Test fun incompletePromptsAreCompactedWithANote() {
        val broken = listOf(
            row("b", 0, AgentRoles.USER, "question b"),
            row("b", 1, AgentRoles.ASSISTANT, null, listOf(LlmToolCall("b-c", "fiat_fetch", "{}"))),
            // no tool result, no final answer: the turn crashed
        )
        val messages = ContextAssembler(AgentConfig()).assemble(toolPrompt("a") + broken + toolPrompt("c"))
        val b = messages.dropWhile { it.content != "question b" }.take(2)
        assertEquals(ContextAssembler.INCOMPLETE_NOTE, b[1].content)
        assertTrue(b[1].toolCalls.isEmpty())
        assertNoOrphanToolMessages(messages)
    }

    @Test fun budgetDropsOldestPromptsFirst() {
        val rows = (1..6).flatMap { toolPrompt("p$it", answer = "x".repeat(100)) }
        val messages = ContextAssembler(AgentConfig(fullTracePrompts = 6, contextCharBudget = 380)).assemble(rows)
        val users = messages.filter { it.role == AgentRoles.USER }.map { it.content }
        assertEquals(listOf("question p4", "question p5", "question p6"), users)
        assertTrue(messages.sumOf { (it.content?.length ?: 0) + it.toolCalls.sumOf { c -> c.name.length + c.arguments.length } } <= 380)
        assertNoOrphanToolMessages(messages)
    }

    @Test fun zeroBudgetMeansNoHistory() {
        assertTrue(ContextAssembler(AgentConfig(contextCharBudget = 0)).assemble(toolPrompt("p")).isEmpty())
    }

    private fun assertNoOrphanToolMessages(messages: List<LlmMessage>) {
        var open = emptySet<String>()
        for (m in messages) when (m.role) {
            AgentRoles.ASSISTANT -> { assertTrue("unanswered tool calls", open.isEmpty()); open = m.toolCalls.map { it.id }.toSet() }
            AgentRoles.TOOL -> { assertTrue("orphan tool message", m.toolCallId in open); open = open - m.toolCallId!! }
            else -> assertTrue(open.isEmpty())
        }
        assertTrue(open.isEmpty())
    }
}
