package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.*
import com.ethereumagent.simulator.core.*
import com.ethereumagent.tools.contract.*
import java.math.BigInteger
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class TransactionFlowTest {
    private val sender = "0x1000000000000000000000000000000000000000"
    private val alice = "0x2000000000000000000000000000000000000000"
    private val bob = "0x3000000000000000000000000000000000000000"
    private val eth = BigInteger.TEN.pow(18)
    private val sepolia = 11_155_111L

    // ---------------------------------------------------------------- harness

    /** Real NativeTransferSessionSimulator over a fake chain: balances evolve step by step inside one session. */
    private inner class FakeChain(var balance: BigInteger) : ForkChainStateProvider, NativeSessionEngine {
        val snapshots = AtomicInteger(); val opened = AtomicInteger()
        val gasCost: BigInteger = BigInteger.valueOf(21_000L * 1_000_000_000L)
        val openedValues = mutableListOf<List<String>>()
        val runRecipients = mutableListOf<String>()
        var costlyRecipient: String? = null
        var pinnedReads = 0

        override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig): ChainSnapshot {
            snapshots.incrementAndGet()
            return ChainSnapshot(
                PinnedBlock(intent.chainId, "100", "0x" + "11".repeat(32), "1700000000", "1000000000", "OSAKA"), "30000000",
                "0x00000000000000000000000000000000000000aa", null, "0",
                listOf(SnapshotAccount(intent.account.address, balance.toString(), "0", "0x")) + intent.steps.map { SnapshotAccount(it.to, "0", "0", "0x") }.distinct(),
            )
        }

        override suspend fun fetchPinnedSnapshot(intent: ExecutionIntent, config: SimulatorConfig, original: ChainSnapshot): ChainSnapshot {
            pinnedReads++
            return original.copy(accounts = original.accounts + intent.steps.map { SnapshotAccount(it.to, "0", "0", "0x") })
        }

        override fun forkReader(config: SimulatorConfig, block: PinnedBlock) = ForkStateReader { _, _, _ -> "0x" }

        /** Contract calls run on the fork path; this fake prices them like transfers of their ETH value. */
        override suspend fun openFork(snapshot: ChainSnapshot, intent: ExecutionIntent, state: ForkStateReader): NativeEngineSession {
            forked++
            return open(snapshot, intent)
        }
        var forked = 0

        override suspend fun open(snapshot: ChainSnapshot, intent: ExecutionIntent): NativeEngineSession {
            opened.incrementAndGet()
            openedValues += intent.steps.map { it.value }
            var current = BigInteger(snapshot.accounts.first().balance) // each session = its own fork state
            return object : NativeEngineSession {
                override suspend fun runStep(stepIndex: Int): NativeStepFacts {
                    val transfer = intent.steps[stepIndex - 1]
                    runRecipients += transfer.to
                    val value = BigInteger(transfer.value)
                    val before = current
                    val gasUsed = if (transfer.to == costlyRecipient) "42000" else "21000"
                    val cost = gasUsed.toBigInteger() * "1000000000".toBigInteger()
                    val ok = before >= value + cost
                    if (ok) current = before - value - cost
                    return NativeStepFacts(stepIndex, if (ok) "success" else "rejected", if (ok) null else "not_enough_eth",
                        if (ok) gasUsed else "0", "1000000000", "1000000", "1000000000", before.toString(), current.toString(),
                        stepIndex.toString(), (stepIndex + if (ok) 1 else 0).toString(), "0", "0", 1)
                }
                override fun close() = Unit
            }
        }
    }

    private class FakeWallet(var connected: ConnectedAccount?, var approveReview: Boolean = true) : TransactionExecutionPort, ConnectedAccountPort {
        var switchesTo: Long? = null
        val switchRequests = mutableListOf<Long>()
        override suspend fun ensureChain(sessionId: String, chainId: Long): Boolean {
            switchRequests += chainId
            val target = switchesTo ?: return false
            connected = connected?.copy(chainId = target); return target == chainId
        }
        val reviews = mutableListOf<ExecutionPlan>()
        val sends = mutableListOf<Pair<String, Int>>()
        val outcomes = mutableMapOf<Int, StepOutcome>()
        private val inFlight = AtomicInteger()
        var overlapped = false
        var afterSend: () -> Unit = {}

        override suspend fun account(context: ToolCallContext) = connected
        var onReview: () -> Unit = {}
        override suspend fun review(plan: ExecutionPlan): Boolean { reviews += plan; onReview(); return approveReview }
        override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome {
            if (inFlight.incrementAndGet() > 1) overlapped = true
            try {
                delay(10)
                sends += plan.sessionId to step.stepIndex
                afterSend()
                return outcomes[step.stepIndex] ?: StepOutcome.Sent("0x" + step.stepIndex.toString().padStart(64, 'a'))
            } finally { inFlight.decrementAndGet() }
        }
    }

    /** JSON-RPC view of the chain for reconciliation: the sender's pending nonce and mined blocks. */
    private class FakeRpc : ChainReadPort {
        var pendingNonce = 7L
        var head = 100L
        val blocks = mutableMapOf<Long, List<JsonObject>>()
        override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement = when (method) {
            "eth_getTransactionCount" -> JsonPrimitive("0x" + pendingNonce.toString(16))
            "eth_blockNumber" -> JsonPrimitive("0x" + head.toString(16))
            "eth_getBlockByNumber" -> buildJsonObject { put("transactions", JsonArray(blocks[params.jsonArray[0].jsonPrimitive.content.drop(2).toLong(16)].orEmpty())) }
            else -> JsonNull
        }
        fun mine(from: String, to: String, wei: String, nonce: Long, hash: String) {
            head++; pendingNonce = maxOf(pendingNonce, nonce + 1)
            blocks[head] = listOf(buildJsonObject {
                put("from", from); put("to", to); put("value", "0x" + BigInteger(wei).toString(16)); put("nonce", "0x" + nonce.toString(16)); put("hash", hash)
            })
        }
    }

    private inner class Harness(balance: BigInteger = 100.toBigInteger() * eth, var rules: TransferPolicy? = null) {
        val rpc = FakeRpc()
        val refs = InMemoryReferenceStore()
        val store = InMemoryTransactionStore()
        val chain = FakeChain(balance)
        val wallet = FakeWallet(ConnectedAccount("eoa", sender, sepolia))
        var now = 1_000L
        var policyRevision = 1L
        val policyEvents = mutableListOf<Triple<String, Int?, String>>()
        val tools = AgentTools.create(refs.ports().copy(
            transactions = store, connectedAccount = wallet, execution = wallet, chainReads = rpc,
            walletState = WalletStatePort { WalletSnapshot(available = true, connected = wallet.connected != null, chainId = wallet.connected?.chainId) },
            simulation = SessionSimulationPort(NativeTransferSessionSimulator(chain, chain), config = { SimulatorConfig("https://unused.invalid", it) }),
            clock = ClockPort { now++ },
            policy = rules?.let { PolicySource { PolicySnapshot(policyRevision, checkNotNull(rules)) } },
            policyLog = PolicyLog { stage, index, code -> policyEvents += Triple(stage, index, code) },
        ))

        suspend fun call(name: String, context: ToolCallContext, args: JsonObjectBuilder.() -> Unit = {}): ToolOutcome =
            tools.invoke(name, buildJsonObject(args), context)

        suspend fun build(context: ToolCallContext, to: String, eth: String, chain: Long = sepolia) =
            call("build_txn", context) { put("to", to); put("value", eth); put("chain_id", chain) }
    }

    private fun ctx(session: String = "chat-a", prompt: String = "prompt-1") = ToolCallContext("user", session, turnId = prompt)
    private fun ToolOutcome.json() = ((this as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
    private fun ToolOutcome.code() = (this as ToolOutcome.Failure).error.code
    private fun JsonObject.str(key: String) = this[key]!!.jsonPrimitive.content

    @Test fun prePolicySkipsThirdTransferInRevmReviewAndDispatch() = runTest {
        val h = Harness(rules = TransferPolicy(transactionLimitWei = eth.toString()))
        listOf("1", "1", "2", "1", "1").forEach { h.build(ctx(), alice, it) }
        val sim = h.call("simulate_txn", ctx()).json()
        assertEquals(listOf(eth.toString().let { listOf(it, it, it, it) }), h.chain.openedValues)
        val third = sim.getValue("steps").jsonArray[2].jsonObject
        assertEquals("policy_violated", third.str("status"))
        assertEquals("pre_policy", third.str("stage"))
        val ticket = sim.str("ticketId")
        val execute = h.call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
        assertEquals(listOf(1, 2, 4, 5), h.wallet.sends.map { it.second })
        val review = h.wallet.reviews.single().reviewJson().getValue("steps").jsonArray
        assertEquals("TRANSACTION_LIMIT_EXCEEDED", review[2].jsonObject.str("reasonCode"))
        assertEquals("policy_violated", execute.getValue("steps").jsonArray[2].jsonObject.str("status"))
        val status = h.call("execution_status", ctx()) { put("ticketId", ticket) }.json()
        assertEquals("policy_violated", status.getValue("steps").jsonArray[2].jsonObject.str("status"))
        assertTrue(h.policyEvents.contains(Triple("pre_policy", 3, "TRANSACTION_LIMIT_EXCEEDED")))
    }

    @Test fun postPolicyReplayRefundsTentativeSpendAndLoadsNewRecipientAtPinnedBlock() = runTest {
        val h = Harness(rules = TransferPolicy(
            dailyLimitWei = (2.toBigInteger() * eth).toString(),
            gasEstimateLimitWei = "21000000000000",
        ))
        val third = "0x4000000000000000000000000000000000000000"
        h.chain.costlyRecipient = bob
        h.build(ctx(), alice, "1")
        h.build(ctx(), bob, "1")
        h.build(ctx(), third, "1")
        val sim = h.call("simulate_txn", ctx()).json()
        assertEquals(listOf(alice, bob, alice, third), h.chain.runRecipients)
        assertEquals(1, h.chain.snapshots.get())
        assertEquals(1, h.chain.pinnedReads)
        assertEquals("post_policy", sim.getValue("steps").jsonArray[1].jsonObject.str("stage"))
        assertEquals("passed", sim.getValue("steps").jsonArray[2].jsonObject.str("status"))
        assertEquals((eth * 2.toBigInteger() + h.chain.gasCost * 2.toBigInteger()).negate().toString(),
            h.store.allSimulations().single().report!!.accountState.native.change)
    }

    @Test fun revmRejectionIsDroppedAndAllPreDeniedDoesNotOpenRevm() = runTest {
        val h = Harness(balance = eth * 3.toBigInteger(), rules = TransferPolicy())
        listOf("1", "10", "1").forEach { h.build(ctx(), alice, it) }
        val partial = h.call("simulate_txn", ctx()).json()
        assertEquals("simulation_failed", partial.getValue("steps").jsonArray[1].jsonObject.str("status"))
        assertEquals(2, h.chain.opened.get())
        assertEquals(1, h.chain.snapshots.get())

        val denied = Harness(rules = TransferPolicy(blockedRecipients = setOf(alice)))
        denied.build(ctx(), alice, "1")
        val result = denied.call("simulate_txn", ctx()).json()
        assertFalse(result.containsKey("ticketId"))
        assertNull(denied.store.allSimulations().single().report)
        assertEquals(0, denied.chain.opened.get())
    }

    @Test fun walletWithoutSavedPolicyPaysWithoutLimits() = runTest {
        // Stored rules are ignored at revision 0: nothing saved means no limits, not a refusal.
        val h = Harness(rules = TransferPolicy(transactionLimitWei = "1"))
        h.policyRevision = 0L // nothing saved for this wallet + network
        h.build(ctx(), alice, "0.1")
        assertTrue(h.call("simulate_txn", ctx()).json().containsKey("ticketId"))
        assertTrue(h.policyEvents.none { it.third == "POLICY_NOT_CONFIGURED" })
    }

    @Test fun simultaneousChatsReserveDailyCapacityAndCountPendingAcrossChats() = runTest {
        val h = Harness(rules = TransferPolicy(dailyLimitWei = eth.toString()))
        val chats = listOf(ctx("chat-a"), ctx("chat-b"))
        val tickets = chats.map { chat ->
            h.build(chat, alice, "1")
            h.call("simulate_txn", chat).json().str("ticketId")
        }
        val result = chats.zip(tickets).map { (chat, id) ->
            async { h.call("execute_txn", chat) { put("ticketId", id) }.json() }
        }.awaitAll()
        assertEquals(1, h.wallet.sends.size)
        assertEquals(1, result.count { it["reasonCode"]?.jsonPrimitive?.content == "DAILY_SPENDING_LIMIT_EXCEEDED" })
    }

    @Test fun revisionAndExpiryCanStopLaterWalletPrompts() = runTest {
        for (expiry in listOf(false, true)) {
            val h = Harness(rules = TransferPolicy())
            repeat(2) { h.build(ctx(), alice, "1") }
            val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
            h.wallet.afterSend = { if (expiry) h.now += 600_000 else h.policyRevision++ }
            val execution = h.call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
            assertEquals(listOf(1), h.wallet.sends.map { it.second })
            assertEquals(if (expiry) "TICKET_EXPIRED" else "POLICY_CHANGED", execution.str("reasonCode"))
            assertEquals("true", execution.str("requiresNewSimulation"))
        }
    }

    // ---------------------------------------------------------------- build

    @Test fun eachBuildAddsAStepAndReturnsOnlySuccess() = runTest {
        val h = Harness()
        repeat(3) { assertEquals(buildJsonObject { put("success", true) }, h.build(ctx(), alice, "0.${it + 1}").json()) }
        val proposal = h.store.allProposals().single()
        assertEquals(listOf(1, 2, 3), proposal.steps.map { it.stepIndex })
        assertEquals(listOf("100000000000000000", "200000000000000000", "300000000000000000"), proposal.steps.map { it.value })
        assertEquals(ProposalStatus.DRAFT, proposal.status)
        assertEquals("prompt-1", proposal.promptId)
    }

    @Test fun aNewPromptStartsANewProposalAndSupersedesTheOldDraft() = runTest {
        val h = Harness()
        h.build(ctx(prompt = "prompt-1"), alice, "1")
        h.build(ctx(prompt = "prompt-2"), bob, "2")
        val (first, second) = h.store.allProposals()
        assertEquals(ProposalStatus.SUPERSEDED, first.status)
        assertEquals(ProposalStatus.DRAFT, second.status)
        assertEquals(listOf(bob), second.steps.map { it.to })
    }

    @Test fun buildLimitsAndValidation() = runTest {
        val h = Harness()
        repeat(10) { h.build(ctx(), alice, "0.01") }
        assertEquals("PROPOSAL_FULL", h.build(ctx(), alice, "0.01").code())
        val other = ctx(prompt = "prompt-2")
        h.build(other, alice, "0.01")
        assertEquals("CHAIN_MISMATCH", h.build(other, alice, "0.01", chain = 1).code())
        assertEquals("UNSUPPORTED_CHAIN", h.build(ctx(prompt = "p3"), alice, "0.01", chain = 137).code())
        assertEquals("UNRESOLVED_PLACEHOLDER", h.build(ctx(prompt = "p4"), "<Placeholder_address_1>", "1").code())
    }

    // ---------------------------------------------------------------- simulate

    @Test fun simulationRunsAllStepsOnOneForkCumulatively() = runTest {
        val h = Harness(balance = 20.toBigInteger() * eth)
        repeat(5) { h.build(ctx(), alice, "3") }
        val result = h.call("simulate_txn", ctx()).json()
        assertTrue(result["success"]!!.jsonPrimitive.boolean)
        assertEquals(5, result["stepCount"]!!.jsonPrimitive.int)
        assertTrue(result.str("ticketId").startsWith("ticket-"))

        val report = h.store.allSimulations().single().report!!
        assertEquals(5, report.steps.size)
        val expected = (15.toBigInteger() * eth + 5.toBigInteger() * h.chain.gasCost).negate()
        assertEquals(expected.toString(), report.accountState.native.change) // 5 × 3 ETH on the SAME state
        assertEquals(1, h.chain.opened.get())
    }

    @Test fun stepsWithoutGasAreSimulatedWithTheDefaultLimit() = runTest {
        var seen: List<String?> = emptyList()
        val port = SessionSimulationPort(object : SessionSimulator {
            override suspend fun openSession(intent: ExecutionIntent, config: SimulatorConfig): SimulationSession { seen = intent.steps.map { it.gas }; throw SimulatorException(SimulatorErrorCode.INTERNAL_ERROR, SimulatorStage.SESSION, false, "stop") }
        }, { SimulatorConfig("https://x.invalid", it) })
        val intent = ExecutionIntent("1", "r", sepolia, ExecutionAccount("eoa", sender), listOf(NativeTransferStep("native_transfer", alice, "1", "0x"), NativeTransferStep("native_transfer", alice, "1", "0x", gas = "50000")))
        runCatching { port.simulate(intent) }
        assertEquals(listOf("1000000", "50000"), seen)
    }

    @Test fun everySimulationUsesAFreshFork() = runTest {
        val h = Harness(balance = 20.toBigInteger() * eth)
        h.build(ctx(prompt = "prompt-1"), alice, "3")
        h.call("simulate_txn", ctx(prompt = "prompt-1"))
        h.build(ctx(prompt = "prompt-2"), alice, "3")
        h.call("simulate_txn", ctx(prompt = "prompt-2"))
        assertEquals(2, h.chain.snapshots.get())
        assertEquals(2, h.chain.opened.get())
        val (first, second) = h.store.allSimulations()
        assertEquals(first.report!!.accountState.native.before, second.report!!.accountState.native.before) // not 17 ETH: fresh state
    }

    @Test fun aFailingStepReportsWhereAndIssuesNoTicket() = runTest {
        val h = Harness(balance = 10.toBigInteger() * eth)
        repeat(5) { h.build(ctx(), alice, "3") }
        val result = h.call("simulate_txn", ctx()).json()
        assertFalse(result["success"]!!.jsonPrimitive.boolean)
        assertEquals(4, result["failedStep"]!!.jsonPrimitive.int)
        assertEquals("not_enough_eth", result.str("reasonCode"))
        assertFalse("ticketId" in result)
        assertEquals(ProposalStatus.SIMULATION_FAILED, h.store.allProposals().single().status)
    }

    @Test fun simulateNeedsAWalletAndAProposal() = runTest {
        val h = Harness()
        assertEquals("NO_PROPOSAL", h.call("simulate_txn", ctx()).code())
        h.wallet.connected = null
        h.build(ctx(), alice, "1")
        assertEquals("WALLET_NOT_CONNECTED", h.call("simulate_txn", ctx()).code())
    }

    // ---------------------------------------------------------------- execute

    @Test fun executeReviewsThenAWalletRejectionEndsTheTicket() = runTest {
        val h = Harness()
        repeat(3) { h.build(ctx(), alice, "1") }
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.wallet.outcomes[2] = StepOutcome.Rejected

        val result = h.call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
        val steps = result["steps"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("sent", "rejected", "cancelled"), steps.map { it.str("status") })
        assertEquals("USER_REJECTED_EARLIER_STEP", steps[2].str("errorCode"))
        assertEquals(listOf(1, 2), h.wallet.sends.map { it.second }) // the wallet never prompts for step 3
        assertEquals("TICKET_CONSUMED", h.call("execute_txn", ctx()) { put("ticketId", ticket) }.code())
        assertTrue(steps[0].str("txHash").startsWith("<Resolved"))
        assertFalse(result.toString().contains("aaaa"))
        assertTrue(steps.all { it.str("policyStatus") == POLICY_NOT_CHECKED })
        // the review saw the real, simulated plan
        val plan = h.wallet.reviews.single()
        assertEquals(sender, plan.from); assertEquals(3, plan.steps.size); assertEquals(eth.toString(), plan.steps[0].value)
        assertEquals(ProposalStatus.CONSUMED, h.store.allProposals().single().status)
        // stored outcomes
        val stored = h.call("execution_status", ctx()) { put("ticketId", ticket) }.json()
        assertEquals(TicketStatus.CONSUMED, stored.str("ticketStatus"))
        assertEquals(listOf("sent", "rejected", "cancelled"), stored["steps"]!!.jsonArray.map { it.jsonObject.str("status") })
    }

    @Test fun cancellingTheReviewSendsNothing() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1"); h.build(ctx(), bob, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.wallet.approveReview = false
        val result = h.call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
        assertFalse(result["success"]!!.jsonPrimitive.boolean)
        assertEquals(listOf("cancelled", "cancelled"), result["steps"]!!.jsonArray.map { it.jsonObject.str("status") })
        assertTrue(h.wallet.sends.isEmpty())
    }

    @Test fun ticketsAreSingleUseLatestOnlyAndExpire() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val first = h.call("simulate_txn", ctx()).json().str("ticketId")
        val second = h.call("simulate_txn", ctx()).json().str("ticketId")
        assertEquals("TICKET_STALE", h.call("execute_txn", ctx()) { put("ticketId", first) }.code())
        assertEquals("TICKET_NOT_FOUND", h.call("execute_txn", ctx()) { put("ticketId", "ticket-made-up") }.code())
        h.call("execute_txn", ctx()) { put("ticketId", second) }.json()
        assertEquals("TICKET_CONSUMED", h.call("execute_txn", ctx()) { put("ticketId", second) }.code())

        h.build(ctx(prompt = "prompt-2"), alice, "1")
        val third = h.call("simulate_txn", ctx(prompt = "prompt-2")).json().str("ticketId")
        h.now += 11 * 60_000
        assertEquals("TICKET_EXPIRED", h.call("execute_txn", ctx(prompt = "prompt-2")) { put("ticketId", third) }.code())
    }

    @Test fun addingATransferAfterSimulationInvalidatesTheTicket() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.build(ctx(), bob, "1")
        assertEquals("TICKET_STALE", h.call("execute_txn", ctx()) { put("ticketId", ticket) }.code())
        assertEquals(2, h.call("simulate_txn", ctx()).json()["stepCount"]!!.jsonPrimitive.int)
    }

    @Test fun executeChecksWalletAccountAndChain() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.wallet.connected = ConnectedAccount("eoa", sender, 1)
        assertEquals("WRONG_CHAIN", h.call("execute_txn", ctx()) { put("ticketId", ticket) }.code()) // user did not switch
        assertEquals(listOf(sepolia), h.wallet.switchRequests)
        h.wallet.connected = ConnectedAccount("eoa", bob, sepolia)
        assertEquals("WRONG_ACCOUNT", h.call("execute_txn", ctx()) { put("ticketId", ticket) }.code())
        h.wallet.connected = ConnectedAccount("eoa", sender, sepolia)
        assertTrue(h.call("execute_txn", ctx()) { put("ticketId", ticket) } is ToolOutcome.Success)
    }

    @Test fun aWalletOnTheWrongChainIsAskedToSwitchThenExecutes() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.wallet.connected = ConnectedAccount("eoa", sender, 1)
        h.wallet.switchesTo = sepolia
        val result = h.call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
        assertEquals(listOf("sent"), result["steps"]!!.jsonArray.map { it.jsonObject.str("status") })
        assertEquals(listOf(sepolia), h.wallet.switchRequests)
    }

    // ---------------------------------------------------------------- unknown outcomes and idempotency

    private suspend fun Harness.executeOne(outcome: StepOutcome, steps: Int = 1): JsonObject {
        repeat(steps) { h -> build(ctx(), if (h == 0) alice else bob, "1") }
        val ticket = call("simulate_txn", ctx()).json().str("ticketId")
        wallet.outcomes[1] = outcome
        return call("execute_txn", ctx()) { put("ticketId", ticket) }.json()
    }

    @Test fun aWalletWithoutAnAnswerIsUnconfirmedNotFailed() = runTest {
        val h = Harness()
        val result = h.executeOne(StepOutcome.Unconfirmed("REQUEST_EXPIRED"), steps = 2)
        val steps = result["steps"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("unconfirmed", "sent"), steps.map { it.str("status") }) // step 2 still offered
        assertTrue(result.str("note").contains("Do not build or send it again"))
        val stored = h.store.executionSteps("user", "chat-a", h.store.allSimulations().last().ticketId!!).first()
        assertEquals("7", stored.nonceBefore); assertEquals("100", stored.blockBefore) // evidence captured before asking
    }

    @Test fun reconciliationFindsAMinedTransferAndReportsItSent() = runTest {
        val h = Harness()
        val ticket = h.executeOne(StepOutcome.Unconfirmed("REQUEST_EXPIRED")).let { h.store.allSimulations().last().ticketId!! }
        h.rpc.mine(sender, alice, eth.toString(), nonce = 7, hash = "0x" + "ee".repeat(32)) // the wallet did broadcast it
        val status = h.call("execution_status", ctx()) { put("ticketId", ticket) }.json()
        val step = status["steps"]!!.jsonArray.single().jsonObject
        assertEquals("sent", step.str("status"))
        assertEquals("0x" + "ee".repeat(32), h.refs.valueOf(ctx(), step.str("txHash")))
        assertFalse("note" in status)
    }

    @Test fun reconciliationMarksNotBroadcastOnlyAfterTheRequestLifetime() = runTest {
        val h = Harness()
        val ticket = h.executeOne(StepOutcome.Unconfirmed("REQUEST_EXPIRED")).let { h.store.allSimulations().last().ticketId!! }
        suspend fun status() = h.call("execution_status", ctx()) { put("ticketId", ticket) }
        assertEquals("unconfirmed", (status() as ToolOutcome.Success).let { (it.output as ToolOutput.Json).value.jsonObject["steps"]!!.jsonArray.single().jsonObject.str("status") })
        h.now += 7 * 60_000 // nonce never moved and the wallet request can no longer be approved
        val step = ((status() as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject["steps"]!!.jsonArray.single().jsonObject
        assertEquals("failed", step.str("status")); assertEquals("NOT_BROADCAST", step.str("errorCode"))
    }

    @Test fun aNonceUsedByAnotherTransactionIsNotClaimedAsOurs() = runTest {
        val h = Harness()
        val ticket = h.executeOne(StepOutcome.Unconfirmed("REQUEST_EXPIRED")).let { h.store.allSimulations().last().ticketId!! }
        h.rpc.mine(sender, bob, "5", nonce = 7, hash = "0x" + "dd".repeat(32)) // the user sent something else
        val step = h.call("execution_status", ctx()) { put("ticketId", ticket) }.json()["steps"]!!.jsonArray.single().jsonObject
        assertEquals("unconfirmed", step.str("status")) // nonce moved, no matching transfer: still unknown
    }

    @Test fun interruptingAnExecutionNeverClaimsTheInFlightStepFailed() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1"); h.build(ctx(), bob, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        val started = kotlinx.coroutines.CompletableDeferred<Unit>()
        val hanging = object : TransactionExecutionPort {
            override suspend fun review(plan: ExecutionPlan) = true
            override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome { started.complete(Unit); kotlinx.coroutines.awaitCancellation() }
        }
        val tools = AgentTools.create(h.refs.ports().copy(transactions = h.store, connectedAccount = h.wallet, execution = hanging, chainReads = h.rpc, clock = ClockPort { h.now++ }))
        val job = async { tools.invoke("execute_txn", buildJsonObject { put("ticketId", ticket) }, ctx()) }
        started.await(); job.cancel(); job.join()
        val steps = h.store.executionSteps("user", "chat-a", ticket)
        assertEquals(listOf("unconfirmed", "cancelled"), steps.map { it.status })
        assertEquals(listOf("INTERRUPTED", "INTERRUPTED"), steps.map { it.errorCode })
        assertEquals(ProposalStatus.CONSUMED, h.store.allProposals().single().status)
    }

    @Test fun aReviewNobodyAnswersEndsAtTheTicketExpiry() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        val silent = object : TransactionExecutionPort {
            override suspend fun review(plan: ExecutionPlan): Boolean = kotlinx.coroutines.awaitCancellation()
            override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome = error("must not send")
        }
        val tools = AgentTools.create(h.refs.ports().copy(transactions = h.store, connectedAccount = h.wallet, execution = silent, clock = ClockPort { h.now++ }))
        val step = (tools.invoke("execute_txn", buildJsonObject { put("ticketId", ticket) }, ctx()) as ToolOutcome.Success).let { (it.output as ToolOutput.Json).value.jsonObject }["steps"]!!.jsonArray.single().jsonObject
        assertEquals("cancelled", step.str("status")); assertEquals("REVIEW_TIMEOUT", step.str("errorCode"))
    }

    @Test fun aStoppedExecutionCancelsTheRest() = runTest {
        val h = Harness()
        val steps = h.executeOne(StepOutcome.Cancelled, steps = 2)["steps"]!!.jsonArray.map { it.jsonObject.str("status") }
        assertEquals(listOf("cancelled", "sent"), steps) // the port decides per step; cancelled = never asked
    }

    @Test fun aDeadProcessLeavesNothingStuck() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        val sim = h.store.allSimulations().last()
        // What a killed process leaves behind: ticket consumed, proposal executing, one step pending.
        h.store.compareAndSetTicketStatus(ticket, "chat-a", TicketStatus.ACTIVE, TicketStatus.CONSUMED)
        h.store.compareAndSetProposalStatus(sim.proposalId, "chat-a", setOf(ProposalStatus.SIMULATED), ProposalStatus.EXECUTING, h.now)
        h.store.saveExecutionStep(ExecutionStepRecord(ticket, 1, sim.simulationId, sim.proposalId, "user", "chat-a", alice, eth.toString(), ExecutionStepStatus.PENDING, updatedAtMs = h.now, nonceBefore = "7", blockBefore = "100"))
        ExecutionReconciler(h.refs.ports().copy(transactions = h.store, chainReads = h.rpc, clock = ClockPort { h.now })).reconcile("user")
        assertEquals("unconfirmed", h.store.executionSteps("user", "chat-a", ticket).single().status) // could still be in the wallet
        assertEquals(ProposalStatus.CONSUMED, h.store.allProposals().single().status)
    }

    @Test fun resendingARecentTransferIsFlagged() = runTest {
        val h = Harness()
        h.executeOne(StepOutcome.Sent("0x" + "1".repeat(64)))
        h.build(ctx(prompt = "prompt-2"), alice, "1") // "try again" with the same transfer
        val sim = h.call("simulate_txn", ctx(prompt = "prompt-2")).json()
        assertEquals("possible_duplicate", sim["warnings"]!!.jsonArray.single().jsonObject.str("code"))
        h.call("execute_txn", ctx(prompt = "prompt-2")) { put("ticketId", sim.str("ticketId")) }
        assertTrue(h.wallet.reviews.last().steps.single().warning!!.contains("sent"))
    }

    // ---------------------------------------------------------------- wallet_status

    @Test fun walletStatusReportsTheWalletsAnswerAndTheChain() = runTest {
        val h = Harness()
        repeat(3) { h.build(ctx(), if (it == 1) bob else alice, "1") }
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.wallet.outcomes[2] = StepOutcome.Unconfirmed("WALLET_OTHER_-32603")
        h.wallet.outcomes[3] = StepOutcome.Rejected
        h.call("execute_txn", ctx()) { put("ticketId", ticket) }

        val status = h.call("wallet_status", ctx()).json() // no ticketId: the chat's latest execution
        assertEquals(ticket, status.str("ticketId"))
        val steps = status["steps"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("approved_and_sent", "wallet_error:other_-32603", "rejected_by_user"), steps.map { it.str("walletAnswer") })
        assertEquals(listOf("broadcast", "not_broadcast", "not_broadcast"), steps.map { it.str("onChain") })
        assertTrue(steps[0].str("txHash").startsWith("<Resolved"))
        assertTrue(status["wallet"]!!.jsonObject["connected"]!!.jsonPrimitive.boolean)
        assertTrue(status["wallet"]!!.jsonObject["onTransactionNetwork"]!!.jsonPrimitive.boolean)
    }

    @Test fun nullOptionalArgumentsAreTreatedAsOmitted() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        h.call("execute_txn", ctx()) { put("ticketId", ticket) }
        assertEquals(ticket, h.call("wallet_status", ctx()) { put("ticketId", JsonNull) }.json().str("ticketId")) // what gpt-oss sent
        // Existing tools accept null optionals. The swap spec uses strict optional fields.
        AgentTools.create(h.refs.ports()).descriptors().forEach { d ->
            val required = d.inputSchema["required"]!!.jsonArray.map { it.jsonPrimitive.content }
            d.inputSchema["properties"]!!.jsonObject.filterKeys { it !in required }.forEach { (key, schema) ->
                val s = schema.jsonObject
                val nullable = (s["type"] as? JsonArray)?.contains(JsonPrimitive("null")) == true || (s["enum"] as? JsonArray)?.contains(JsonNull) == true || s["oneOf"] != null
                assertEquals("${d.name}.$key nullability: $s", d.name != "swap_tokens", nullable)
            }
        }
    }

    @Test fun walletStatusWithoutExecutionsSaysSo() = runTest {
        assertEquals("TICKET_NOT_FOUND", Harness().call("wallet_status", ctx()).code())
    }

    // ---------------------------------------------------------------- multiple chats

    @Test fun chatsNeverSeeEachOthersProposalsOrTickets() = runTest {
        val h = Harness()
        val a = ctx("chat-a"); val b = ctx("chat-b")
        h.build(a, alice, "1")
        h.build(b, bob, "2"); h.build(b, bob, "3") // B is newer and bigger
        val ticketA = h.call("simulate_txn", a).json().str("ticketId")
        val ticketB = h.call("simulate_txn", b).json().str("ticketId")

        val (simA, simB) = h.store.allSimulations()
        assertEquals(1, simA.report!!.steps.size); assertEquals(2, simB.report!!.steps.size)
        assertEquals(ProposalStatus.SIMULATED, h.store.allProposals().first { it.sessionId == "chat-a" }.status) // B did not supersede A

        assertEquals("TICKET_NOT_FOUND", h.call("execute_txn", a) { put("ticketId", ticketB) }.code())
        assertEquals("TICKET_NOT_FOUND", h.call("execution_status", b) { put("ticketId", ticketA) }.code())
        val execB = h.call("execute_txn", b) { put("ticketId", ticketB) }.json()
        val execA = h.call("execute_txn", a) { put("ticketId", ticketA) }.json()
        assertEquals(2, execB["steps"]!!.jsonArray.size); assertEquals(1, execA["steps"]!!.jsonArray.size)
        assertEquals(listOf(alice), h.wallet.reviews.last().steps.map { it.to })
    }

    @Test fun concurrentExecutionsOfOneTicketRunOnce() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "1")
        val ticket = h.call("simulate_txn", ctx()).json().str("ticketId")
        val results = List(3) { async { h.call("execute_txn", ctx()) { put("ticketId", ticket) } } }.awaitAll()
        assertEquals(1, results.count { it is ToolOutcome.Success })
        assertEquals(1, h.wallet.sends.size)
    }

    @Test fun concurrentChatsSimulateIndependently() = runTest {
        val h = Harness(balance = 10.toBigInteger() * eth)
        val chats = (1..4).map { ctx("chat-$it") }
        chats.forEachIndexed { i, c -> repeat(i + 1) { h.build(c, alice, "1") } }
        val results = chats.map { c -> async { h.call("simulate_txn", c).json() } }.awaitAll()
        assertEquals(listOf(1, 2, 3, 4), results.map { it["stepCount"]!!.jsonPrimitive.int })
        val sims = h.store.allSimulations().associateBy { it.sessionId }
        chats.forEachIndexed { i, c ->
            val change = (BigInteger.valueOf(i + 1L) * (eth + h.chain.gasCost)).negate()
            assertEquals(change.toString(), sims.getValue(c.chatSessionId).report!!.accountState.native.change)
        }
    }

    // ---------------------------------------------------------------- build_smart_txn

    private val link = "0x779877a7b0d9e8603169ddbd7836e478b4624789"
    private val payee = "0x338e8a07c5ce91f8bdaf301dc0c28d36f09b308a"

    private suspend fun Harness.fetchAbi(context: ToolCallContext, contract: String, chain: Long = sepolia) =
        call("get_abi", context) { put("contract_address", contract); put("tag", 0); put("chain_id", chain) }

    private suspend fun Harness.buildTransfer(context: ToolCallContext, token: String, to: String, amount: String, chain: Long = sepolia, fetch: Boolean = true) =
        (if (fetch) fetchAbi(context, token, chain) else null).let { call("build_smart_txn", context) {
            put("to", token); put("value", JsonNull); put("chain_id", chain); put("function_name", "transfer")
            put("input_types", buildJsonArray { add("address"); add("uint256") }); put("output_types", buildJsonArray { add("bool") })
            put("parameters", buildJsonArray { add(to); add(amount) })
        } }

    @Test fun smartCallIsAddedToTheProposalWithStandardAbiCalldata() = runTest {
        val h = Harness()
        val amount = "1442305159120708886"
        val out = h.buildTransfer(ctx(), link, payee, amount).json()
        assertEquals(1, out["stepIndex"]!!.jsonPrimitive.int)
        assertEquals("transfer(address,uint256)", out.str("function"))
        val step = h.store.allProposals().single().steps.single()
        assertEquals("contract_call", step.kind)
        assertEquals(link, step.to)
        assertEquals("0", step.value)
        // 0x + keccak256("transfer(address,uint256)")[0..4] + left-padded address word + left-padded amount word
        val expected = "0xa9059cbb" + payee.drop(2).padStart(64, '0') + BigInteger(amount).toString(16).padStart(64, '0')
        assertEquals(expected, step.data)
        assertEquals(ContractCall("transfer(address,uint256)", listOf(payee, amount)), step.call)
        assertNoRaw(out.toString(), payee.drop(2), link.drop(2))
    }

    @Test fun smartCallsAndTransfersAreSimulatedAndExecutedTogether() = runTest {
        val h = Harness(rules = TransferPolicy(allowContractCalls = true))
        h.build(ctx(), alice, "0.1")
        h.buildTransfer(ctx(), "link", payee, "5") // a registered token symbol resolves on the chain_id
        val proposal = h.store.allProposals().single()
        assertEquals(listOf("native_transfer", "contract_call"), proposal.steps.map { it.kind })
        assertEquals(link, proposal.steps[1].to)

        val simulated = h.call("simulate_txn", ctx()).json()
        assertTrue(simulated["success"]!!.jsonPrimitive.boolean)
        assertEquals(2, simulated["stepCount"]!!.jsonPrimitive.int)
        assertEquals(1, h.chain.forked) // any contract call runs the whole request on the fork engine

        val executed = h.call("execute_txn", ctx()) { put("ticketId", simulated.str("ticketId")) }.json()
        assertEquals(listOf("sent", "sent"), executed["steps"]!!.jsonArray.map { it.jsonObject.str("status") })
        val plan = h.wallet.reviews.single()
        assertEquals(proposal.steps[1].data, plan.steps[1].data)
        assertEquals("transfer(address,uint256)", plan.steps[1].call?.signature)
        assertNull(plan.steps[0].call)
        assertEquals(listOf(1, 2), h.wallet.sends.map { it.second })
    }

    @Test fun smartCallsAreSkippedWhenThePolicyDisallowsContractCalls() = runTest {
        val h = Harness(rules = TransferPolicy())
        h.build(ctx(), alice, "0.1")
        h.buildTransfer(ctx(), link, payee, "5")
        val result = h.call("simulate_txn", ctx()).json()
        val steps = result["steps"]!!.jsonArray.map { it.jsonObject }
        assertEquals("passed", steps[0].str("status"))
        assertEquals(ExecutionStepStatus.POLICY_VIOLATED, steps[1].str("status"))
        assertEquals("CONTRACT_CALL_DISABLED", steps[1].str("reasonCode"))
    }

    @Test fun smartCallValidation() = runTest {
        val h = Harness()
        assertEquals("UNSUPPORTED_CHAIN", h.buildTransfer(ctx(), link, payee, "5", chain = 137).code())
        assertEquals("INVALID_INPUT", h.buildTransfer(ctx(), "0x0000000000000000000000000000000000000000", payee, "5", fetch = false).code())
        assertEquals("REFERENCE_NOT_FOUND", h.buildTransfer(ctx(), "notatoken", payee, "5", fetch = false).code())
        h.build(ctx(), alice, "0.1")
        assertEquals("CHAIN_MISMATCH", h.buildTransfer(ctx(), "link", payee, "5", chain = 1).code())
        assertTrue(h.store.allProposals().single().steps.none { it.kind == "contract_call" })
    }

    @Test fun tokenAmountsAreScaledWithTheResolvedUnitMultiplier() = runTest {
        val h = Harness()
        val amount = "<ResolvedAmount1>".also { h.refs.save(ctx(), StoredResolution("<Placeholder_val_1>", "number", "0.01", it, "firewall_vault")) }
        val token = h.call("resolve", ctx()) { put("placeholder", "LINK"); put("tag", "public_address"); put("chain_id", sepolia) }.json()
        assertEquals(18, token["decimals"]!!.jsonPrimitive.int)
        val calc = h.call("reference_calculator", ctx()) { put("expression", "$amount * ${token.str("unitMultiplier")}") }.json().str("reference")
        h.buildTransfer(ctx(), token.str("resolvedPlaceholder"), payee, calc)
        val step = h.store.allProposals().single().steps.single()
        assertEquals(link, step.to)
        assertEquals(listOf(payee, "10000000000000000"), step.call?.parameters) // 0.01 LINK = 10^16 base units
    }

    @Test fun smartCallsRequireTheContractAbiFetchedFirst() = runTest {
        val h = Harness()
        val refused = h.buildTransfer(ctx(), link, payee, "5", fetch = false) as ToolOutcome.Failure
        assertEquals("ABI_REQUIRED", refused.error.code)
        assertTrue(h.store.allProposals().isEmpty())
        // No explorer is configured: a registered token still gets the standard ERC-20 ABI.
        val abi = h.fetchAbi(ctx(), "link")
        assertTrue((abi as ToolOutcome.Success).output.toString().contains("transfer"))
        assertEquals(1, h.buildTransfer(ctx(), link, payee, "5", fetch = false).json()["stepIndex"]!!.jsonPrimitive.int)
        // The ABI is per chat.
        assertEquals("ABI_REQUIRED", h.buildTransfer(ctx(session = "chat-b"), link, payee, "5", fetch = false).code())
    }

    @Test fun theAbiDefinesTheFunctionAndItsTypes() = runTest {
        val h = Harness()
        h.fetchAbi(ctx(), link)
        fun args(name: String, params: List<String>, types: List<String>? = null, value: String? = null) = buildJsonObject {
            put("to", link); put("chain_id", sepolia); put("function_name", name); put("value", value?.let(::JsonPrimitive) ?: JsonNull)
            put("parameters", JsonArray(params.map(::JsonPrimitive))); types?.let { put("input_types", JsonArray(it.map(::JsonPrimitive))) }
        }
        assertEquals("FUNCTION_NOT_FOUND", h.tools.invoke("build_smart_txn", args("mint", listOf(payee, "5")), ctx()).code())
        assertEquals("FUNCTION_NOT_FOUND", h.tools.invoke("build_smart_txn", args("transfer", listOf(payee)), ctx()).code())
        assertEquals("FUNCTION_NOT_FOUND", h.tools.invoke("build_smart_txn", args("transfer", listOf(payee, "5"), listOf("address", "uint128")), ctx()).code())
        assertEquals("INVALID_INPUT", h.tools.invoke("build_smart_txn", args("transfer", listOf(payee, "5"), value = "0.1"), ctx()).code()) // not payable
        // Types come from the ABI; "uint" from a caller normalizes to the ABI's uint256.
        val ok = h.tools.invoke("build_smart_txn", args("approve", listOf(payee, "7"), listOf("address", "uint")), ctx()).json()
        assertEquals("approve(address,uint256)", ok.str("function"))
        assertTrue(h.store.allProposals().single().steps.single().data.startsWith("0x095ea7b3"))
    }

    @Test fun explorerAbisAreUsedAndCachedUnderTheCalledAddress() = runTest {
        val h = Harness()
        val explorer = FakeAbiExplorer("""[{"type":"function","name":"deposit","stateMutability":"payable","inputs":[],"outputs":[]}]""")
        val tools = AgentTools.create(h.refs.ports().copy(transactions = h.store, explorer = explorer))
        val vault = "0x4000000000000000000000000000000000000000"
        tools.invoke("get_abi", buildJsonObject { put("contract_address", vault); put("tag", 0); put("chain_id", sepolia) }, ctx())
        val out = tools.invoke("build_smart_txn", buildJsonObject {
            put("to", vault); put("chain_id", sepolia); put("function_name", "deposit"); put("value", "0.5"); put("parameters", JsonArray(emptyList()))
        }, ctx()).json()
        assertEquals("deposit()", out.str("function"))
        assertEquals(listOf(vault), explorer.abiRequests)
        assertEquals("500000000000000000", h.store.allProposals().single().steps.single().value)
    }

    // ---------------------------------------------------------------- idempotency within a request

    private suspend fun Harness.simulateAndExecute(context: ToolCallContext): ToolOutcome {
        val ticket = call("simulate_txn", context).json().str("ticketId")
        return call("execute_txn", context) { put("ticketId", ticket) }
    }

    @Test fun aWalletRejectionEndsTheRequestUntilTheUserAsksAgain() = runTest {
        val h = Harness()
        h.wallet.outcomes[1] = StepOutcome.Rejected
        h.build(ctx(), alice, "0.1")
        assertEquals("rejected", h.simulateAndExecute(ctx()).json()["steps"]!!.jsonArray.single().jsonObject.str("status"))
        // The agent rebuilds in the same request: no new review is opened.
        h.build(ctx(), alice, "0.1")
        assertEquals("USER_DECLINED", h.simulateAndExecute(ctx()).code())
        assertEquals(1, h.wallet.reviews.size)
        // A new message from the user is a new request.
        h.wallet.outcomes.clear()
        h.build(ctx(prompt = "prompt-2"), alice, "0.1")
        assertEquals("sent", h.simulateAndExecute(ctx(prompt = "prompt-2")).json()["steps"]!!.jsonArray.single().jsonObject.str("status"))
        assertEquals(2, h.wallet.reviews.size)
    }

    @Test fun cancellingTheInAppReviewAlsoEndsTheRequest() = runTest {
        val h = Harness()
        h.wallet.approveReview = false
        h.build(ctx(), alice, "0.1")
        h.simulateAndExecute(ctx())
        h.wallet.approveReview = true
        h.build(ctx(), bob, "0.2")
        assertEquals("USER_DECLINED", h.simulateAndExecute(ctx()).code())
        assertEquals(1, h.wallet.reviews.size)
    }

    @Test fun aSentTransferIsNeverOfferedAgainInTheSameRequest() = runTest {
        val h = Harness()
        h.build(ctx(), alice, "0.1")
        h.simulateAndExecute(ctx())
        h.build(ctx(), alice, "0.1")
        assertEquals("ALREADY_SUBMITTED", h.simulateAndExecute(ctx()).code())
        // A different transfer in the same request is still allowed (e.g. a swap after its approval).
        h.build(ctx(), bob, "0.2")
        assertEquals("sent", h.simulateAndExecute(ctx()).json()["steps"]!!.jsonArray.single().jsonObject.str("status"))
        assertEquals(listOf(1, 1), h.wallet.sends.map { it.second })
    }

    @Test fun anApprovedTicketThatFailsItsDispatchCheckIsNotReopenedForAnotherReview() = runTest {
        val h = Harness(rules = TransferPolicy())
        h.build(ctx(), alice, "0.1")
        h.wallet.onReview = { h.policyRevision++ } // the policy changes while the user is approving
        val result = h.simulateAndExecute(ctx()).json()
        assertEquals("POLICY_CHANGED", result.str("reasonCode"))
        assertTrue(h.wallet.sends.isEmpty())
        assertEquals(ProposalStatus.CONSUMED, h.store.allProposals().single().status)
        assertEquals("NO_PROPOSAL", h.call("simulate_txn", ctx()).code()) // nothing left to re-review
    }

    private fun assertNoRaw(text: String, vararg raw: String) = raw.forEach { assertFalse(text.lowercase().contains(it.lowercase())) }
}
