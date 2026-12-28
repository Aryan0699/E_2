package com.ethereumagent.tools.core

import java.math.BigInteger
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

/** Executions running in this process; reconciliation never touches them. */
internal object ActiveExecutions {
    private val tickets = ConcurrentHashMap.newKeySet<String>()
    private val proposals = ConcurrentHashMap.newKeySet<String>()
    fun begin(ticketId: String, proposalId: String) { tickets += ticketId; proposals += proposalId }
    fun end(ticketId: String, proposalId: String) { tickets -= ticketId; proposals -= proposalId }
    fun hasTicket(id: String) = id in tickets
    fun hasProposal(id: String) = id in proposals
}

/**
 * Resolves execution steps whose outcome is unknown (`pending` after a crash, `unconfirmed` after
 * a wallet request that got no definite answer) from on-chain evidence, so a transfer is never
 * reported as "not sent" while it might have been broadcast, and never silently retried.
 *
 * - The sender's pending nonce did not move past the value recorded before the request, and the
 *   wallet request can no longer be approved ([requestLifetimeMs]) → `failed` / NOT_BROADCAST.
 * - A mined transaction from the sender with the step's recipient and value, at or after that
 *   nonce, is found in the blocks since the request → `sent` with its real hash.
 * - Anything else stays `unconfirmed`: the wallet's activity is the source of truth.
 */
class ExecutionReconciler(
    private val ports: ToolPorts,
    private val requestLifetimeMs: Long = 6 * 60_000,
    private val maxScanBlocks: Int = 40,
) {
    /** Reconciles the user's unresolved steps and finishes executions abandoned by a dead process. Returns steps changed. */
    suspend fun reconcile(userId: String): Int {
        val store = ports.transactions ?: return 0
        var changed = 0
        val unresolved = store.unresolvedExecutionSteps(userId).filterNot { ActiveExecutions.hasTicket(it.ticketId) }
        val recent = store.recentExecutionSteps(userId, 0)
        val knownHashes = recent.mapNotNull { it.txHash?.lowercase() }.toMutableSet()
        for (step in unresolved) {
            val resolved = try { resolve(step, knownHashes) } catch (error: CancellationException) { throw error } catch (_: Exception) { null } ?: continue
            store.saveExecutionStep(resolved)
            resolved.txHash?.let { knownHashes += it.lowercase() }
            changed++
        }
        for (submitted in recent) {
            if (submitted.status != ExecutionStepStatus.SENT || submitted.data == "0x" ||
                ActiveExecutions.hasTicket(submitted.ticketId)) continue
            val receipt = try {
                contractReceipt(submitted)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                null
            } ?: continue
            store.atomically {
                val current = store.executionSteps(submitted.userId, submitted.sessionId, submitted.ticketId)
                    .firstOrNull { it.stepIndex == submitted.stepIndex }
                if (current?.status == ExecutionStepStatus.SENT && current.txHash == submitted.txHash) {
                    store.saveExecutionStep(receipt)
                    changed++
                }
            }
        }
        // A process that died mid-execution leaves its proposal "executing" forever.
        for (proposal in store.proposalsInStatus(userId, ProposalStatus.EXECUTING)) {
            if (ActiveExecutions.hasProposal(proposal.proposalId)) continue
            store.compareAndSetProposalStatus(proposal.proposalId, proposal.sessionId, setOf(ProposalStatus.EXECUTING), ProposalStatus.CONSUMED, ports.clock.nowMs())
        }
        return changed
    }

    private suspend fun contractReceipt(step: ExecutionStepRecord): ExecutionStepRecord? {
        val rpc = ports.chainReads ?: return null
        val store = ports.transactions ?: return null
        val hash = step.txHash?.takeIf(HASH::matches) ?: return null
        val sim = store.simulationByTicket(step.userId, step.sessionId, step.ticketId) ?: return null
        val proposal = store.proposal(step.userId, step.sessionId, step.proposalId) ?: return null
        val call = proposal.steps.firstOrNull { it.stepIndex == step.stepIndex } ?: return null
        val receipt = SwapChain(rpc, sim.chainId).receipt(hash, sim.account, call) ?: return null
        val (status, error) = when (receipt) {
            SwapReceipt.CONFIRMED -> ExecutionStepStatus.CONFIRMED to null
            SwapReceipt.REVERTED -> ExecutionStepStatus.REVERTED to "TRANSACTION_REVERTED"
            SwapReceipt.MISMATCH -> ExecutionStepStatus.UNCONFIRMED to "TRANSACTION_MISMATCH"
        }
        return step.copy(status = status, errorCode = error, updatedAtMs = ports.clock.nowMs())
    }

    private suspend fun resolve(step: ExecutionStepRecord, knownHashes: Set<String>): ExecutionStepRecord? {
        val now = ports.clock.nowMs()
        val interrupted = step.status == ExecutionStepStatus.PENDING // not active: its process died mid-request
        val store = ports.transactions!!
        val simulation = store.simulationByTicket(step.userId, step.sessionId, step.ticketId)
        val rpc = ports.chainReads
        val nonceBefore = step.nonceBefore?.toBigIntegerOrNull()
        if (simulation == null || rpc == null || nonceBefore == null) {
            return if (interrupted) step.copy(status = ExecutionStepStatus.UNCONFIRMED, errorCode = "INTERRUPTED", updatedAtMs = now) else null
        }
        val chain = simulation.chainId
        val from = simulation.account
        val pendingNonce = quantity(rpc.call(chain, "eth_getTransactionCount", buildJsonArray { add(from); add("pending") }))
        if (pendingNonce <= nonceBefore) {
            return when {
                now - step.updatedAtMs >= requestLifetimeMs ->
                    step.copy(status = ExecutionStepStatus.FAILED, errorCode = "NOT_BROADCAST", updatedAtMs = now)
                interrupted -> step.copy(status = ExecutionStepStatus.UNCONFIRMED, errorCode = "INTERRUPTED", updatedAtMs = now)
                else -> null
            }
        }
        val match = findTransfer(rpc, chain, from, nonceBefore, step, knownHashes)
        return when {
            match != null -> step.copy(status = ExecutionStepStatus.SENT, txHash = match, errorCode = null, updatedAtMs = now)
            interrupted -> step.copy(status = ExecutionStepStatus.UNCONFIRMED, errorCode = "INTERRUPTED", updatedAtMs = now)
            else -> null // the nonce moved but no matching mined transfer yet: still unknown
        }
    }

    /** A mined transfer from [from] to the step's recipient with its value, nonce ≥ [nonce], not already attributed. */
    private suspend fun findTransfer(rpc: ChainReadPort, chain: Long, from: String, nonce: BigInteger, step: ExecutionStepRecord, knownHashes: Set<String>): String? {
        val latest = quantity(rpc.call(chain, "eth_blockNumber", JsonArray(emptyList())))
        val start = step.blockBefore?.toBigIntegerOrNull() ?: (latest - maxScanBlocks.toBigInteger())
        val end = latest.min(start + maxScanBlocks.toBigInteger())
        var block = start.max(BigInteger.ZERO)
        while (block <= end) {
            val result = rpc.call(chain, "eth_getBlockByNumber", buildJsonArray { add("0x" + block.toString(16)); add(true) })
            val transactions = ((result as? JsonObject)?.get("transactions") as? JsonArray).orEmpty()
            for (element in transactions) {
                val tx = element as? JsonObject ?: continue
                if (!tx.text("from").equals(from, true)) continue
                if (quantity(tx["nonce"]) < nonce) continue
                if (!tx.text("to").equals(step.to, true)) continue
                if (quantity(tx["value"]) != step.value.toBigInteger()) continue
                if (!(tx.text("input") ?: "0x").equals(step.data, true)) continue
                val hash = tx.text("hash")?.lowercase() ?: continue
                if (hash !in knownHashes) return hash
            }
            block += BigInteger.ONE
        }
        return null
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull

    private fun quantity(element: JsonElement?): BigInteger {
        val text = (element as? JsonPrimitive)?.contentOrNull ?: throw IllegalStateException("missing quantity")
        return if (text.startsWith("0x")) BigInteger(text.drop(2).ifEmpty { "0" }, 16) else BigInteger(text)
    }
}
