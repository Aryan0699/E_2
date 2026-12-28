package com.ethereumagent.agent.core

import org.junit.Assert.assertTrue
import org.junit.Test

class SystemPromptDefaultNetworkTest {
    private fun defaultLine(chain: Long) =
        SystemPrompt.build(listOf("build_txn"), chain).lines().first { it.startsWith("- Network default:") }

    @Test fun theAppDefaultsToSepolia() {
        assertTrue(AgentConfig().defaultChainId == AgentConfig.SEPOLIA)
        assertTrue(defaultLine(AgentConfig.SEPOLIA).contains("use Sepolia (chain_id 11155111) without asking"))
    }

    @Test fun aHarnessCanDefaultToMainnet() {
        assertTrue(defaultLine(AgentConfig.MAINNET).contains("use Ethereum mainnet (chain_id 1) without asking"))
    }
}
