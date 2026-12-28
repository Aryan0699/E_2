package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.*
import com.ethereumagent.tools.contract.*
import java.math.BigInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.bouncycastle.jcajce.provider.digest.Keccak
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SwapFlowTest {
    @Test fun nativeSwapUsesAtomicRefundAndOrdinaryReview() = runTest {
        val h = Harness()
        val prepared = h.swap("eth", "usdc")
        assertEquals("awaiting_signature", prepared.text("status"))
        assertTrue(h.dispatched.isEmpty())
        assertEquals("500", prepared["quote"]!!.jsonObject.text("poolFee"))
        val result = h.execute(prepared.ticket())
        assertEquals("confirmed", result["steps"]!!.jsonArray.single().jsonObject.text("status"))
        assertEquals(listOf(ContractOperation.SWAP), h.reviews)
        val call = h.dispatched.single()
        assertEquals("1000000000000000000", call.value)
        assertTrue(call.data.startsWith("0xac9650d8"))
        val calls = AbiCodec.decode(listOf("bytes[]"), "0x" + call.data.drop(10)).single().jsonArray
        assertTrue(calls[0].jsonPrimitive.content.startsWith("0x04e45aaf"))
        assertEquals("0x12210e8a", calls[1].jsonPrimitive.content)
    }

    @Test fun insufficientAllowanceKeepsToolSuspendedAndCreatesOneChild() = runTest {
        val h = Harness()
        val gate = CompletableDeferred<Boolean>()
        h.approvalReview = gate
        val call = async { h.swap("USDC", "WETH") }
        runCurrent()
        assertEquals(listOf(ContractOperation.APPROVAL), h.reviews)
        assertFalse(call.isCompleted)
        assertTrue(h.dispatched.isEmpty())
        gate.complete(true)
        val swap = call.await()
        assertEquals("awaiting_signature", swap.text("status"))
        val approval = h.dispatched.single()
        assertTrue(approval.data.startsWith("0x095ea7b3"))
        assertEquals(1_000_000L.toBigInteger(), approval.data.takeLast(64).toBigInteger(16))
        val parent = h.store.allSimulations().first().ticketId!!
        assertEquals(swap.ticket(), h.resume(parent).ticket())
        assertEquals(swap.ticket(), h.resume(parent).ticket())
        h.execute(swap.ticket())
        assertEquals(listOf(ContractOperation.APPROVAL, ContractOperation.SWAP), h.reviews)
        assertEquals(listOf("0x095ea7b3", "0x04e45aaf"), h.dispatched.map { it.data.take(10) })
    }

    @Test fun checksExactBoundaryAndBlocksChangesBetweenReviewAndDispatch() = runTest {
        val h = Harness()
        h.nextOutputs.addAll(listOf(9950, 9949))
        val prepared = h.swap("ETH", "USDC")
        assertEquals("awaiting_signature", prepared.text("status"))
        assertEquals("0.5", prepared["quote"]!!.jsonObject.text("simulatedSlippagePercent"))
        val result = h.execute(prepared.ticket())
        assertEquals("SLIPPAGE_LIMIT_EXCEEDED", result.text("reasonCode"))
        assertEquals("0.51", result["swap"]!!.jsonObject["quote"]!!.jsonObject.text("simulatedSlippagePercent"))
        assertTrue(h.dispatched.isEmpty())
        assertEquals(1, h.reviews.size)
        assertTrue(exceedsSlippage(BigInteger.valueOf(101), BigInteger.valueOf(100), 50))
        assertFalse(exceedsSlippage(BigInteger.valueOf(10_000), BigInteger.valueOf(9951), 50))
    }

    @Test fun measuredMinimumOutputRevertIsPolicyBlockedWithoutReview() = runTest {
        val h = Harness()
        h.priceRevert = true
        h.nextOutputs.add(9900)
        val prepared = h.swap("ETH", "USDC")
        assertEquals("blocked", prepared.text("status"))
        assertEquals("SLIPPAGE_LIMIT_EXCEEDED", prepared["proposal"]!!.jsonObject.text("reasonCode"))
        assertEquals("1", prepared["quote"]!!.jsonObject.text("simulatedSlippagePercent"))
        assertTrue(h.reviews.isEmpty())
        assertTrue(h.dispatched.isEmpty())
        assertEquals(2, h.simulated.size)
        assertNotEquals(h.simulated[0], h.simulated[1])
    }

    @Test fun warningCannotBypassPolicy() = runTest {
        val h = Harness()
        h.otherRevert = true
        val prepared = h.swap("ETH", "USDC")
        assertEquals("execution_reverted", prepared["proposal"]!!.jsonObject.text("warning"))
        h.quote = 9900
        val result = h.execute(prepared.ticket())
        assertEquals(1, h.revertReviews)
        assertEquals("SLIPPAGE_LIMIT_EXCEEDED", result.text("reasonCode"))
        assertTrue(h.dispatched.isEmpty())
    }

    @Test fun pendingRecoveryIsIdempotentAndApprovalIsNeverSentTwice() = runTest {
        val h = Harness()
        h.mine = false
        val pending = h.swap("USDC", "WETH")
        assertEquals("approval_required", pending.text("status"))
        val id = pending["approval"]!!.jsonObject.text("ticketId")
        assertEquals(1, h.dispatched.size)
        h.mine = true
        val fromFirst = async { h.resume(id) }
        val fromRestart = async { h.resume(id, AgentTools.create(h.ports)) }
        assertEquals(fromFirst.await().ticket(), fromRestart.await().ticket())
        assertEquals(2, h.store.allSimulations().size)
        assertEquals(1, h.dispatched.size)
    }

    @Test fun approvalDeclineAndContractPolicyPrecludeDispatch() = runTest {
        val h = Harness()
        h.approvalReview = CompletableDeferred(false)
        val declined = h.swap("USDC", "WETH")
        assertEquals("approval_blocked", declined.text("status"))
        assertEquals("USER_CANCELLED", declined["approval"]!!.jsonObject.text("reasonCode"))
        h.allowCalls = false
        val blocked = h.swap("ETH", "USDC")
        assertEquals("CONTRACT_CALL_DISABLED", blocked["proposal"]!!.jsonObject.text("reasonCode"))
        assertTrue(h.dispatched.isEmpty())
    }

    @Test fun swapWithoutANetworkIsRefusedEvenWhenTheWalletIsConnected() = runTest {
        val h = Harness()
        val args = JsonObject(h.args("ETH", "USDC") - "chainId")
        val failure = h.registry.invoke("swap_tokens", args, h.context) as ToolOutcome.Failure
        assertEquals("INVALID_INPUT", failure.error.code)
        assertTrue(failure.error.message.contains("chainId"))
    }

    @Test fun resolutionUsesTheLocalChainSpecificRegistry() = runTest {
        val refs = InMemoryReferenceStore()
        refs.contracts["my_token"] = "0x4444444444444444444444444444444444444444"
        var connectedChain: Long? = null
        val ports = refs.ports().copy(
            connectedAccount = ConnectedAccountPort { connectedChain?.let { ConnectedAccount("eoa", "0x1000000000000000000000000000000000000000", it) } },
        )
        val tools = AgentTools.create(ports)
        val context = ToolCallContext("user", "chat")
        suspend fun address(name: String, chain: Long? = null): Pair<String, String?> {
            val result = tools.invoke("resolve", buildJsonObject {
                put("placeholder", name); put("tag", "public_address")
                chain?.let { put("chain_id", it) }
            }, context).result()
            return result.text("resolver") to refs.valueOf(context, result.text("resolvedPlaceholder"))
        }
        assertEquals("local_token_registry" to swapDeployment(1).token("USDC").address, address("usdc", 1))
        assertEquals("local_token_registry" to swapDeployment(1).token("DAI").address, address("DAI", 1))
        assertEquals("local_token_registry" to swapDeployment(11_155_111).token("USDC").address, address("usdc", 11_155_111))

        // Saved contracts in ContractReferenceRepository resolve with or without chain_id.
        assertEquals("contract_registry" to "0x4444444444444444444444444444444444444444", address("MY_TOKEN"))
        assertEquals("contract_registry" to "0x4444444444444444444444444444444444444444", address("my_token", 1))

        // Without chain_id and without a connected chain, registered token symbols explain why chain_id is needed.
        val missingChain = tools.invoke("resolve", buildJsonObject {
            put("placeholder", "USDC"); put("tag", "public_address")
        }, context).result()
        assertEquals("UNRESOLVED", missingChain.text("status"))
        assertTrue(missingChain.text("unresolvedReason").contains("chain_id"))

        // The wallet's network never fills in a missing chain_id: the network must come from the user.
        connectedChain = 11_155_111L
        val stillMissing = tools.invoke("resolve", buildJsonObject { put("placeholder", "USDC"); put("tag", "public_address") }, context).result()
        assertEquals("UNRESOLVED", stillMissing.text("status"))
    }

    @Test fun revocationSendsOnlyZeroApprovalAfterReview() = runTest {
        val h = Harness()
        h.allowance = BigInteger.TEN
        val permissions = SwapRuntime(h.ports)
        assertEquals(listOf("WETH", "USDC", "LINK"), permissions.allowances(h.context).map { it.token })
        val result = (permissions.revoke(h.context, "USDC") as ToolOutput.Json).value.jsonObject
        assertEquals("true", result.text("success"))
        assertEquals(listOf(ContractOperation.REVOCATION), h.reviews)
        assertEquals(BigInteger.ZERO, h.dispatched.single().data.takeLast(64).toBigInteger(16))
    }

    @Test fun sufficientAllowanceSkipsAuthorizationAndStrictInputsAreRejected() = runTest {
        val h = Harness()
        h.allowance = BigInteger.valueOf(1_000_000)
        val prepared = h.swap("USDC", "WETH")
        assertEquals("awaiting_signature", prepared.text("status"))
        assertTrue(h.reviews.isEmpty())
        for (bad in listOf(
            buildJsonObject { put("slippageBps", JsonNull) },
            buildJsonObject { put("unknown", JsonNull) },
            buildJsonObject { put("amountIn", "1.0000001") },
            buildJsonObject { put("tokenOut", "ETH") },
        )) {
            val result = h.registry.invoke("swap_tokens", JsonObject(h.args("USDC", "WETH") + bad), h.context)
            assertEquals("INVALID_INPUT", (result as ToolOutcome.Failure).error.code)
        }
    }

    @Test fun eip7702DelegatedEoaCanSwapButContractAccountCannot() = runTest {
        val delegated = Harness()
        // An EOA upgraded with EIP-7702 (e.g. a wallet "smart account") reports a delegation designator as code.
        delegated.ownerCode = "0xef0100" + "ff".repeat(20)
        assertEquals("awaiting_signature", delegated.swap("eth", "usdc").text("status"))

        val contract = Harness()
        contract.ownerCode = "0x6080604052"
        val result = contract.registry.invoke("swap_tokens", contract.args("eth", "usdc"), contract.context)
        assertEquals("INVALID_INPUT", (result as ToolOutcome.Failure).error.code)
    }

    private class Harness {
        val context = ToolCallContext("user", "chat", turnId = "turn")
        val owner = "0x" + "ab".repeat(20)
        val pool = "0x" + "10".repeat(20)
        val chain = 11_155_111L
        val block = PinnedBlock(chain, "100", "0x" + "bc".repeat(32), "0", "1", "OSAKA")
        val deployment = swapDeployment(chain)
        val store = InMemoryTransactionStore()
        val dispatched = mutableListOf<ExecutionPlanStep>()
        val reviews = mutableListOf<ContractOperation>()
        val simulated = mutableListOf<String>()
        val nextOutputs = ArrayDeque<Int>()
        val submitted = mutableMapOf<String, ExecutionPlanStep>()
        var allowance = BigInteger.ZERO
        var ownerCode = "0x"
        var quote = 10_000
        var mine = true
        var allowCalls = true
        var priceRevert = false
        var otherRevert = false
        var revertReviews = 0
        var approvalReview: CompletableDeferred<Boolean>? = null

        private val wallet = object : TransactionExecutionPort {
            override suspend fun review(plan: ExecutionPlan): Boolean {
                val operation = plan.steps.single().contract!!.operation
                reviews += operation
                return if (operation == ContractOperation.APPROVAL) approvalReview?.await() ?: true else true
            }

            override suspend fun reviewRevertingSwap(plan: ExecutionPlan): Boolean {
                revertReviews++
                return review(plan)
            }

            override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome {
                dispatched += step
                val hash = "0x" + dispatched.size.toString(16).padStart(64, '0')
                submitted[hash] = step
                return StepOutcome.Sent(hash)
            }
        }

        val ports = InMemoryReferenceStore().ports().copy(
            transactions = store,
            connectedAccount = ConnectedAccountPort { ConnectedAccount("eoa", owner, chain) },
            execution = wallet,
            simulation = object : ReplaySimulationPort {
                override fun replay(chainId: Long) = SimulationReplay { intent ->
                    object : SimulationSession {
                        override val stepCount = 1
                        override val pinnedBlock = block
                        override suspend fun runStep(stepIndex: Int) = simulateStep(intent)
                        override fun close() = Unit
                    }
                }

                override suspend fun simulate(intent: ExecutionIntent) = simulateStep(intent)
            },
            chainReads = object : ChainReadPort {
                override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement {
                    assertEquals(chain, chainId)
                    val args = params.jsonArray
                    return when (method) {
                        "eth_chainId" -> JsonPrimitive(chain.toBigInteger().hexQuantity())
                        "eth_getBlockByNumber" -> buildJsonObject { put("number", "0x64"); put("hash", block.hash) }
                        "eth_getCode" -> JsonPrimitive(if (args[0].jsonPrimitive.content.equals(owner, true)) ownerCode else "0x")
                        "eth_getBalance" -> JsonPrimitive("0x8ac7230489e80000")
                        "eth_getTransactionCount" -> JsonPrimitive("0x0")
                        "eth_blockNumber" -> JsonPrimitive("0x64")
                        "eth_getTransactionReceipt" -> {
                            val hash = args[0].jsonPrimitive.content
                            val step = if (mine) submitted[hash] else null
                            if (step == null) return JsonNull
                            if (step.contract?.operation in setOf(ContractOperation.APPROVAL, ContractOperation.REVOCATION)) allowance = step.data.takeLast(64).toBigInteger(16)
                            buildJsonObject { put("transactionHash", hash); put("blockNumber", "0x64"); put("blockHash", block.hash); put("status", "0x1") }
                        }
                        "eth_getTransactionByHash" -> {
                            val hash = args[0].jsonPrimitive.content
                            val step = submitted.getValue(hash)
                            buildJsonObject {
                                put("hash", hash); put("blockHash", block.hash); put("from", owner); put("to", step.to)
                                put("value", step.value.toBigInteger().hexQuantity()); put("input", step.data)
                            }
                        }
                        "eth_call" -> {
                            assertEquals(block.hash, args[1].jsonObject.text("blockHash"))
                            val data = args[0].jsonObject.text("data")
                            val output = when (data.take(10)) {
                                "0x1698ee82" -> word(if (data.takeLast(64).toBigInteger(16) == 500.toBigInteger()) pool else "0x0")
                                "0xc6a5026a" -> word(quote.toString(16)) + word("0").repeat(3)
                                "0x70a08231" -> word("ffffffffffff")
                                "0xdd62ed3e" -> word(allowance.toString(16))
                                else -> error("Unexpected call ${data.take(10)}")
                            }
                            JsonPrimitive("0x$output")
                        }
                        else -> error("Unexpected RPC $method")
                    }
                }
            },
            policy = PolicySource { PolicySnapshot(1, TransferPolicy(allowContractCalls = allowCalls)) },
        )
        val registry = AgentTools.create(ports)

        private fun simulateStep(intent: ExecutionIntent): SimulationReport {
            val step = intent.steps.single()
            simulated += step.data
            val approval = step.data.startsWith("0x095ea7b3")
            val inner = if (step.data.startsWith("0xac9650d8")) {
                AbiCodec.decode(listOf("bytes[]"), "0x" + step.data.drop(10)).single().jsonArray[0].jsonPrimitive.content
            } else step.data
            val minimum = if (approval) BigInteger.ZERO else inner.dropLast(64).takeLast(64).toBigInteger(16)
            val minimumRevert = priceRevert && minimum.signum() > 0
            val revert = !approval && (minimumRevert || otherRevert)
            val (output, logs) = when {
                minimumRevert -> AbiCodec.encodeCall("Error", listOf("string"), listOf("Too little received")) to emptyList()
                revert -> "0x" to emptyList()
                approval -> "0x" + word("1") to listOf(
                    SimulationLog(step.to, listOf(topic("Approval(address,address,uint256)"), "0x" + word(owner), "0x" + word(deployment.router)),
                        "0x" + step.data.takeLast(64)),
                )
                else -> {
                    val amount = nextOutputs.removeFirstOrNull() ?: quote
                    val token = "0x" + inner.substring(10 + 64 + 24, 10 + 128)
                    val value = "0x" + word(amount.toString(16))
                    value to listOf(SimulationLog(token, listOf(topic("Transfer(address,address,uint256)"), "0x" + word(pool), "0x" + word(owner)), value))
                }
            }
            return SimulationReport(
                simulationId = "s", requestId = intent.requestId, intentHash = "hash",
                chain = SimulatedChain(chain, block.number, "1", block.hash),
                account = SimulatedAccount("eoa", owner),
                outcome = SimulationOutcome(!revert, 1.takeIf { revert }),
                steps = listOf(StepReport(
                    1, "contract_call", if (revert) "rejected" else "success", "execution_reverted".takeIf { revert },
                    "100000", "100000", "2000000", "1000000", "2", "1", output, logs,
                )),
                gas = GasSummary("100000", "2000000"),
                accountState = AccountStateReport(BalanceChange("20", "19", "-1")),
                notices = emptyList(), checks = SimulationChecks(true, true), durationMs = 0,
            )
        }

        fun args(input: String, output: String) = buildJsonObject {
            put("tokenIn", input); put("tokenOut", output); put("amountIn", "1"); put("chainId", chain)
        }
        suspend fun swap(input: String, output: String) = registry.invoke("swap_tokens", args(input, output), context).result()
        suspend fun execute(ticket: String) = registry.invoke("execute_txn", buildJsonObject { put("ticketId", ticket) }, context).result()
        suspend fun resume(ticket: String, tools: AgentToolRegistry = registry) =
            tools.invoke("continue_swap", buildJsonObject { put("approvalTicketId", ticket) }, context).result()
    }
}

private fun JsonObject.text(field: String) = getValue(field).jsonPrimitive.content
private fun JsonObject.ticket() = getValue("proposal").jsonObject.text("ticketId")
private fun ToolOutcome.result(): JsonObject {
    if (this is ToolOutcome.Failure) error(error.toString())
    return ((this as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
}
private fun word(value: String) = value.removePrefix("0x").padStart(64, '0')
private fun topic(text: String) = "0x" + Keccak.Digest256().digest(text.toByteArray()).joinToString("") { "%02x".format(it.toInt() and 255) }
