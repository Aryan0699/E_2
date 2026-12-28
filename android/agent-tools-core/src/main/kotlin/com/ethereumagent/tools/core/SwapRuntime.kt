package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolOutput
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class SwapAllowance(val token: String, val amount: String, val spender: String)

/** Android host entry points for recovery and wallet permissions. */
class SwapRuntime(ports: ToolPorts) {
    private val tools = ToolHandlers(ports)

    suspend fun recover(userId: String) {
        for (pending in tools.store().pendingSwapContinuations(userId)) {
            try {
                tools.continueSwap(
                    buildJsonObject { put("approvalTicketId", pending.approvalTicketId) },
                    ToolCallContext(userId, pending.sessionId, turnId = pending.promptId),
                    quietRpc = true,
                )
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // A later status refresh can retry unavailable wallet/RPC/policy state.
            }
        }
    }

    suspend fun allowances(context: ToolCallContext): List<SwapAllowance> {
        val account = tools.swapAccount(context)
        val chain = tools.swapChain(account.chainId ?: invalid("Connect the wallet on a supported network."))
        return swapRpc {
            val block = chain.latestBlock()
            chain.deployment.tokens.mapNotNull { token ->
                val allowance = chain.allowance(account.address, token, block)
                allowance.takeIf { it.signum() > 0 }?.let {
                    SwapAllowance(token.symbol, formatSwapUnits(it.toString(), token.decimals), chain.deployment.router)
                }
            }
        }
    }

    suspend fun revoke(context: ToolCallContext, token: String): ToolOutput {
        val account = tools.swapAccount(context)
        val chainId = account.chainId ?: invalid("Connect the wallet on a supported network.")
        val chain = tools.swapChain(chainId)
        val asset = chain.deployment.token(swapSymbol(token, "token"))
        if (swapRpc { chain.allowance(account.address, asset, chain.latestBlock()) }.signum() == 0) {
            invalid("The router allowance is already zero.")
        }
        val proposal = tools.contractProposal(context, chainId, approvalStep(chainId, asset.symbol, "0", revoke = true))
        val snapshot = tools.swapPolicy(PolicyScope(context.userId, account.address.lowercase(), chainId))
        val evaluation = tools.evaluateContract(proposal, account.address, snapshot)
        val record = tools.store().atomically { tools.persistContract(proposal, account.address, snapshot, evaluation) }
        val ticket = record.ticketId
            ?: throw com.ethereumagent.tools.contract.ToolException(
                "REVOCATION_BLOCKED", "The revocation could not be prepared.",
                listOf(com.ethereumagent.tools.contract.ToolErrorDetail(issue = record.reasonCode ?: "SIMULATION_FAILED")),
            )
        return execute(context, ticket)
    }

    suspend fun execute(context: ToolCallContext, ticketId: String): ToolOutput =
        tools.executeTxn(buildJsonObject { put("ticketId", ticketId) }, context, userInitiated = true)
}
