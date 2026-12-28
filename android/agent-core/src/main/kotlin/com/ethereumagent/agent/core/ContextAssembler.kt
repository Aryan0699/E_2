package com.ethereumagent.agent.core

/**
 * Builds the history part of an LLM request from `agent_context_messages`.
 *
 * Policy:
 * - only whole prompts, so an assistant `tool_calls` message is never separated from its tool results;
 * - the newest [AgentConfig.fullTracePrompts] prompts keep their full tool traces, older ones are
 *   compacted to the user message and the final answer;
 * - a prompt whose trace did not finish (crash, model error, step limit) is compacted to the user
 *   message plus [INCOMPLETE_NOTE], so the model knows it was not answered;
 * - history is capped at [AgentConfig.contextCharBudget] characters, dropping the oldest prompts first.
 */
class ContextAssembler(private val config: AgentConfig) {

    fun assemble(rows: List<ContextMessage>): List<LlmMessage> {
        val prompts = rows.filter { it.seq >= 0 }.groupBy { it.promptId }.values.map { group -> group.sortedBy { it.seq } }
            .sortedBy { group -> group.first().id }
        val selected = ArrayDeque<List<LlmMessage>>()
        var used = 0
        for ((age, prompt) in prompts.asReversed().withIndex()) {
            val candidates = buildList {
                if (age < config.fullTracePrompts) full(prompt)?.let(::add)
                add(compact(prompt))
            }
            val fit = candidates.firstOrNull { used + size(it) <= config.contextCharBudget } ?: break
            used += size(fit)
            selected.addFirst(fit)
        }
        return selected.flatten()
    }

    /** The prompt exactly as exchanged, or null when its trace is not a complete, well-formed exchange. */
    private fun full(prompt: List<ContextMessage>): List<LlmMessage>? = if (isComplete(prompt)) prompt.map { it.toLlm() } else null

    private fun compact(prompt: List<ContextMessage>): List<LlmMessage> {
        val user = prompt.firstOrNull { it.role == AgentRoles.USER }
        val answer = if (isComplete(prompt)) prompt.last().content else null
        return listOfNotNull(
            user?.let { LlmMessage(AgentRoles.USER, it.content.orEmpty()) },
            LlmMessage(AgentRoles.ASSISTANT, answer ?: INCOMPLETE_NOTE),
        )
    }

    private fun isComplete(prompt: List<ContextMessage>): Boolean {
        if (prompt.firstOrNull()?.role != AgentRoles.USER) return false
        val last = prompt.last()
        if (last.role != AgentRoles.ASSISTANT || last.toolCalls.isNotEmpty() || last.content.isNullOrBlank()) return false
        var pending = emptySet<String>()
        for (message in prompt.drop(1)) {
            when (message.role) {
                AgentRoles.ASSISTANT -> {
                    if (pending.isNotEmpty()) return false
                    pending = message.toolCalls.map { it.id }.toSet()
                }
                AgentRoles.TOOL -> {
                    if (message.toolCallId !in pending) return false
                    pending = pending - message.toolCallId!!
                }
                else -> return false
            }
        }
        return pending.isEmpty()
    }

    private fun size(messages: List<LlmMessage>) =
        messages.sumOf { (it.content?.length ?: 0) + it.toolCalls.sumOf { call -> call.name.length + call.arguments.length } }

    companion object {
        const val INCOMPLETE_NOTE = "[previous request did not complete]"
    }
}

internal fun ContextMessage.toLlm() = LlmMessage(role, content, toolCalls, toolCallId, toolName)
