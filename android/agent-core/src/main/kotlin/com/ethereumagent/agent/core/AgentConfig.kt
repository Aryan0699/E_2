package com.ethereumagent.agent.core

import com.ethereumagent.tools.core.IdGenerator
import java.util.UUID

data class AgentConfig(
    /** Tools offered to the model. Simulation and execution tools are deliberately excluded. */
    val allowedTools: Set<String> = DEFAULT_TOOLS,
    /**
     * LLM rounds with tools per prompt. Some models make one tool call per round, and a 10-transfer
     * request needs ~33 (resolve ×20, build ×10, simulate, execute). When the cap is hit, one final
     * round without tools asks the model to report what happened.
     */
    val maxIterations: Int = 24,
    val maxToolCallsPerPrompt: Int = 40,
    val maxToolResultChars: Int = 8_000,
    /** Prompts of history loaded into context (whole prompts only). */
    val maxContextPrompts: Int = 8,
    /** The newest prompts that keep their full tool traces; older ones are compacted to question + answer. */
    val fullTracePrompts: Int = 3,
    /** Upper bound on the characters of loaded history; the oldest prompts are dropped first. */
    val contextCharBudget: Int = 24_000,
    /** Extra attempts for a retryable LLM failure (429, 5xx, timeout). */
    val llmRetries: Int = 4,
    val llmRetryDelayMs: Long = 750,
    /**
     * Longest wait honoured when the provider asks for a delay (rate limits); longer requests fail fast.
     * Token-per-minute limits ask for up to a minute, and giving up mid-turn (e.g. right after a
     * simulation or an execution) is worse than waiting.
     */
    val maxLlmRetryWaitMs: Long = 65_000,
    /** The network used when the user names none: Sepolia in the app; an eval harness may pass mainnet (1). */
    val defaultChainId: Long = SEPOLIA,
) {
    init {
        require(maxIterations >= 1 && maxToolCallsPerPrompt >= 1 && maxToolResultChars >= 256)
        require(defaultChainId == MAINNET || defaultChainId == SEPOLIA) { "defaultChainId must be 1 or 11155111" }
        require(maxContextPrompts >= 0 && fullTracePrompts >= 0 && contextCharBudget >= 0 && llmRetries >= 0)
    }

    companion object {
        const val MAINNET = 1L
        const val SEPOLIA = 11_155_111L

        /**
         * Write tools: native transfers (build_txn), contract calls (build_smart_txn) and registered swap
         * operations. Everything built is simulated, policy-checked and reviewed before the wallet sees it.
         */
        val DEFAULT_TOOLS: Set<String> = linkedSetOf(
            "resolve", "reference_calculator", "build_txn", "build_smart_txn", "simulate_txn", "execute_txn", "execution_status", "wallet_status", "swap_tokens", "continue_swap",
            "read_chain", "get_abi", "get_sol_code", "fiat_fetch",
        )
    }
}

/**
 * Identifier formats shared by the agent, the tools and the firewall:
 * - sessionId `chat-<uuid>` = ToolCallContext.chatSessionId = FirewallRequest.sessionId
 * - promptId `prompt-<uuid>` = ToolCallContext.turnId = FirewallRequest.requestId
 */
class AgentIds(private val ids: IdGenerator = IdGenerator { prefix -> "$prefix-${UUID.randomUUID()}" }) {
    fun newSessionId(): String = ids.next(SESSION_PREFIX)
    fun newPromptId(): String = ids.next(PROMPT_PREFIX)

    companion object {
        const val SESSION_PREFIX = "chat"
        const val PROMPT_PREFIX = "prompt"
    }
}
