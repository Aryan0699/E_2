package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.tools.contract.ToolCallContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import org.bouncycastle.jcajce.provider.digest.Keccak

@Serializable
data class DeploymentEvidence(
    val artifactId: String,
    val factory: String,
    val factoryCodeHash: String,
    val predictedAddress: String? = null,
    val probeTarget: String? = null,
    val probe: String = "0x",
    val expected: String = "0x",
    val createdByPriorStep: Int? = null,
    val deployedCodeHash: String? = null,
)

data class DeploymentFactory(val address: String, val codeHash: String)

data class DeploymentTest(
    val label: String, val calldata: String, val expected: String, val reverts: Boolean,
    val setupCalls: List<String> = emptyList(),
)
data class DeploymentTestResult(val label: String, val passed: Boolean)

/** Local-only entry point for artifact-owned deployment calldata. */
class DeploymentRuntime(private val ports: ToolPorts) {
    private val tools = ToolHandlers(ports)

    suspend fun account(context: ToolCallContext, chain: Long): String {
        require(chain in SUPPORTED_CHAINS)
        val account = ports.connectedAccount?.account(context) ?: invalid("Connect an EOA wallet to deploy.")
        if (account.type != "eoa" || !ADDRESS.matches(account.address)) invalid("Connect an EOA wallet to deploy.")
        return account.address.lowercase()
    }

    suspend fun verifyFactory(chain: Long, factory: DeploymentFactory, block: String = "latest") {
        if (!factoryReady(chain, factory, block)) invalid("The CREATE2 factory has not been deployed.")
    }

    suspend fun factoryReady(chain: Long, factory: DeploymentFactory, block: String = "latest"): Boolean {
        if (!ADDRESS.matches(factory.address) || !HASH.matches(factory.codeHash)) invalid("The deployment factory is not configured.")
        val chainResult = rpc(chain, "eth_chainId")
        if (chainResult.content()?.removePrefix("0x")?.toLongOrNull(16) != chain) invalid("The RPC network did not match the selected chain.")
        val code = code(chain, factory.address, block)
        if (code == "0x") return false
        if (hashHex(code) != factory.codeHash.lowercase()) invalid("The factory runtime hash did not match.")
        return true
    }

    suspend fun verifyProxyImplementation(chain: Long, address: String, uups: Boolean) {
        if (!ADDRESS.matches(address) || code(chain, address) == "0x") invalid("Enter an implementation address with deployed code on this network.")
        if (!uups) return
        val declaredSlot = ports.chainReads?.call(chain, "eth_call", buildJsonArray {
            add(buildJsonObject { put("to", address); put("data", encodeCall("proxiableUUID", emptyList(), emptyList())) })
            add("latest")
        }).content()
        if (!declaredSlot.equals("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", true)) {
            invalid("The implementation did not report the UUPS implementation slot. Which UUPS implementation should the proxy use?")
        }
    }

    suspend fun review(context: ToolCallContext, chain: Long, sender: String, steps: List<ProposalStep>): JsonObject {
        if (steps.isEmpty() || steps.size > MAX_PROPOSAL_STEPS || steps.any { it.deployment == null }) invalid("Invalid deployment plan.")
        val store = tools.store()
        val deployment = requireNotNull(steps.first().deployment)
        verifyFactory(chain, DeploymentFactory(deployment.factory, deployment.factoryCodeHash))
        if (!account(context, chain).equals(sender, true)) invalid("The connected wallet changed.")
        // An earlier wallet call can finish after Android or the wallet timed out.
        ExecutionReconciler(ports).reconcile(context.userId)
        val history = store.recentExecutionSteps(context.userId, 0)
        val verifiedPrefix = steps.takeWhileWithReceipt(history, context, chain, sender)
        val remaining = steps.drop(verifiedPrefix).mapIndexed { index, step ->
            val evidence = requireNotNull(step.deployment)
            step.copy(stepIndex = index + 1, deployment = evidence.copy(
                createdByPriorStep = evidence.createdByPriorStep?.minus(verifiedPrefix)?.takeIf { it > 0 },
            ))
        }
        if (remaining.isEmpty()) return buildJsonObject { put("success", true); put("alreadyConfirmed", true) }
        val now = ports.clock.nowMs()
        val proposal = Proposal(
            ports.ids.next("deploy"), context.userId, context.chatSessionId, context.turnId ?: deployment.artifactId,
            chain, remaining, ProposalStatus.DRAFT, now, now,
        )
        store.atomically {
            store.supersedeOpenProposals(context.userId, context.chatSessionId, proposal.proposalId, now)
            store.saveProposal(proposal)
        }
        val simulated = tools.simulateTxn(JsonObject(emptyMap()), context, deploymentProposal = proposal.proposalId,
            expectedAccount = sender) as com.ethereumagent.tools.contract.ToolOutput.Json
        val result = simulated.value.jsonObject
        val ticket = (result["ticketId"] as? JsonPrimitive)?.contentOrNull ?: return result
        return (tools.executeTxn(buildJsonObject { put("ticketId", ticket) }, context, deploymentAuthorized = true)
            as com.ethereumagent.tools.contract.ToolOutput.Json).value.jsonObject
    }

    private suspend fun List<ProposalStep>.takeWhileWithReceipt(
        history: List<ExecutionStepRecord>, context: ToolCallContext, chain: Long, sender: String,
    ): Int {
        var prefix = 0
        var foundUnsent = false
        for (step in this) {
            val relevant = history.filter { row ->
                row.to.equals(step.to, true) && row.value == step.value && row.data == step.data &&
                    row.status in setOf(ExecutionStepStatus.CONFIRMED, ExecutionStepStatus.SENT,
                        ExecutionStepStatus.PENDING, ExecutionStepStatus.UNCONFIRMED)
            }.firstOrNull { row ->
                tools.store().simulationByTicket(context.userId, row.sessionId, row.ticketId)
                    ?.let { it.chainId == chain && it.account.equals(sender, true) } == true
            }
            if (relevant == null) {
                foundUnsent = true
                continue
            }
            if (relevant.status != ExecutionStepStatus.CONFIRMED || relevant.txHash == null || foundUnsent ||
                verifyStep(chain, requireNotNull(step.deployment), relevant.txHash) != null
            ) invalid("An earlier deployment step needs reconciliation. Check Activity before retrying.")
            prefix++
        }
        return prefix
    }

    /** Every test gets a fresh pinned state with the same initial deployment sequence. */
    suspend fun test(
        chain: Long, sender: String, steps: List<ProposalStep>, tests: List<DeploymentTest>,
    ): List<DeploymentTestResult> {
        val deployment = requireNotNull(steps.last().deployment)
        val target = requireNotNull(deployment.predictedAddress)
        val replay = (ports.simulation as? ReplaySimulationPort)?.replay(chain)
            ?: invalid("Pinned deployment tests are unavailable.")
        return tests.take(8).mapNotNull { test ->
            val setup = test.setupCalls.take(3).map { data ->
                NativeTransferStep("contract_call", target, "0", data, gas = DEPLOYMENT_GAS,
                    createdByPriorStep = steps.last().stepIndex, deployment = true)
            }
            val intent = ExecutionIntent("1", "contract-test", chain, ExecutionAccount("eoa", sender),
                steps.map(::deploymentIntentStep) + setup + NativeTransferStep("contract_call", deployment.factory, "0",
                    encodeCall("inspect", listOf("address", "bytes"), listOf(target, test.calldata)), gas = DEPLOYMENT_GAS),
            )
            replay.open(intent).use { session ->
                for (index in 1..steps.size) {
                    if (!session.runStep(index).outcome.allSucceeded) return@use null
                }
                for (index in setup.indices) {
                    if (!session.runStep(steps.size + index + 1).outcome.allSucceeded) return@use null
                }
                val probe = session.runStep(steps.size + setup.size + 1)
                val raw = probe.steps.lastOrNull()?.output ?: return@use null
                if (!probe.outcome.allSucceeded) return@use null
                val decoded = AbiCodec.decode(listOf("bool", "bytes"), raw)
                val success = decoded[0].jsonPrimitive.boolean
                val matches = if (test.reverts) !success else success && decoded[1].jsonPrimitive.content.equals(test.expected, true)
                DeploymentTestResult(test.label, matches)
            }
        }
    }

    internal suspend fun verifyStep(chain: Long, evidence: DeploymentEvidence, hash: String): String? {
        val receipt = withTimeoutOrNull(90_000) {
            var receipt: JsonObject?
            do {
                receipt = rpc(chain, "eth_getTransactionReceipt", hash) as? JsonObject
                if (receipt == null) delay(2_000)
            } while (receipt == null)
            receipt
        } ?: return "DEPLOYMENT_RECEIPT_PENDING"
        if (!receipt["transactionHash"].content().equals(hash, true)) return "DEPLOYMENT_RECEIPT_PENDING"
        if (receipt["status"].content() != "0x1") return "DEPLOYMENT_REVERTED"
        val block = receipt["blockNumber"].content() ?: return "DEPLOYMENT_RECEIPT_PENDING"
        if (evidence.predictedAddress != null) {
            val deployed = code(chain, evidence.predictedAddress, block)
            if (deployed == "0x") return "DEPLOYED_CODE_MISSING"
            if (evidence.deployedCodeHash != null && hashHex(deployed) != evidence.deployedCodeHash) {
                return "DEPLOYED_CODE_MISMATCH"
            }
        }
        if (evidence.probeTarget != null && evidence.probe != "0x") {
            val observed = ports.chainReads?.call(chain, "eth_call", buildJsonArray {
                add(buildJsonObject { put("to", evidence.probeTarget); put("data", evidence.probe) })
                add(block)
            }).content() ?: return "DEPLOYMENT_PROBE_FAILED"
            if (!observed.equals(evidence.expected, true)) return "DEPLOYMENT_PROBE_FAILED"
        }
        return null
    }

    suspend fun code(chain: Long, address: String, block: String = "latest") =
        rpc(chain, "eth_getCode", address, block).content() ?: invalid("The network did not return contract code.")

    private suspend fun rpc(chain: Long, method: String, vararg words: String) =
        ports.chainReads?.call(chain, method, buildJsonArray { words.forEach { add(it) } })
            ?: invalid("The network read is unavailable.")

    companion object {
        private val HASH = Regex("^0x[0-9a-fA-F]{64}$")
        // ERC-2470's published runtime, verified on the selected chain before use.
        private val singletonFactory = DeploymentFactory(
            "0xce0042b868300000d44a59004da54a005ffdcf9f",
            "0xc4d5542b53a8b779595a20a8ddd60e58a6c49d3c3decc2df83ced1c69c8ca807",
        )
        private val singletonSalt = "0x" + "0".repeat(64)
        private val HEX_BYTES = Regex("^0x(?:[0-9a-fA-F]{2})*$")
        internal const val DEPLOYMENT_GAS = "12000000"

        fun encodeCall(name: String, types: List<String>, values: List<String>) = AbiCodec.encodeCall(name, types, values)
        fun encodeArguments(types: List<String>, values: List<String>) = AbiCodec.encodeArguments(types, values)

        fun bundledFactory(initCode: String, codeHash: String): DeploymentFactory =
            DeploymentFactory(create2Address(singletonFactory.address, hex(singletonSalt), initCode), codeHash)

        fun bootstrapFactoryStep(artifact: String, initCode: String, codeHash: String): ProposalStep {
            val predicted = bundledFactory(initCode, codeHash).address
            val calldata = encodeCall("deploy", listOf("bytes", "bytes32"), listOf(initCode, singletonSalt))
            return ProposalStep(1, "contract_call", singletonFactory.address, "0", calldata,
                call = ContractCall("Set up CREATE2 factory", listOf("Factory address $predicted")),
                deployment = DeploymentEvidence(artifact, singletonFactory.address, singletonFactory.codeHash,
                    predictedAddress = predicted, deployedCodeHash = codeHash),
            )
        }

        fun deployStep(index: Int, artifact: String, factory: DeploymentFactory, sender: String,
                       initCode: String, probe: String = "0x", expected: String = "0x"): ProposalStep {
            require(index > 0 && ADDRESS.matches(sender) && ADDRESS.matches(factory.address))
            require(HEX_BYTES.matches(initCode) && initCode.length in 4..98_306)
            val salt = "0x" + hash("$artifact:$index".toByteArray()).toHex()
            val effective = hash(hex(encodeArguments(listOf("address", "bytes32"), listOf(sender, salt))))
            val predicted = create2Address(factory.address, effective, initCode)
            val data = encodeCall("deploy", listOf("bytes32", "bytes", "bytes", "bytes"), listOf(salt, initCode, probe, expected))
            return ProposalStep(index, "contract_call", factory.address, "0", data,
                call = ContractCall("deploy(bytes32,bytes,bytes,bytes)", listOf("Predicted address $predicted")),
                deployment = DeploymentEvidence(artifact, factory.address, factory.codeHash, predicted, predicted, probe, expected),
            )
        }

        private fun create2Address(factory: String, salt: ByteArray, initCode: String): String =
            "0x" + hash(byteArrayOf(0xff.toByte()) + hex(factory) + salt + hash(hex(initCode))).takeLast(20).toByteArray().toHex()

        private fun hash(bytes: ByteArray) = Keccak.Digest256().digest(bytes)
        fun hashText(value: String) = "0x" + hash(value.toByteArray()).toHex()
        private fun hashHex(value: String) = "0x" + hash(hex(value)).toHex()
        private fun hex(value: String): ByteArray {
            require(HEX_BYTES.matches(value))
            return value.drop(2).chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        }
        private fun ByteArray.toHex() = joinToString("") { "%02x".format(it) }

        internal fun deploymentIntentStep(step: ProposalStep) = NativeTransferStep(step.kind, step.to, step.value, step.data, gas = DEPLOYMENT_GAS, createdByPriorStep = step.deployment?.createdByPriorStep, deployment = true)
    }
}

private fun JsonElement?.content() = (this as? JsonPrimitive)?.contentOrNull

/** Deployment prerequisites are indivisible and setup probes run against the same simulated state. */
internal suspend fun simulateDeployment(
    simulator: ReplaySimulationPort,
    intent: ExecutionIntent,
    steps: List<ProposalStep>,
    policy: TransactionPolicy,
    spent: java.math.BigInteger,
    log: PolicyLog,
): PolicySimulation {
    fun rejected(index: Int, code: String, stage: String, status: String): PolicySimulation {
        log.event(stage, index, code)
        return PolicySimulation(null, steps.map {
            if (it.stepIndex == index) SimulationStepDecision(index, status, stage, code)
            else SimulationStepDecision(it.stepIndex, ExecutionStepStatus.CANCELLED, stage, "DEPLOYMENT_DEPENDENCY")
        })
    }
    for (step in steps) {
        val prior = step.deployment?.createdByPriorStep ?: continue
        if (prior >= step.stepIndex || steps.getOrNull(prior - 1)?.deployment?.predictedAddress != step.to) {
            return rejected(step.stepIndex, "DEPLOYMENT_DEPENDENCY", "simulation", ExecutionStepStatus.FAILED)
        }
    }
    var cumulative = spent
    for (step in steps) {
        val blocked = policy.pre(step, cumulative)
        if (blocked != null) return rejected(step.stepIndex, blocked, "pre_policy", ExecutionStepStatus.POLICY_VIOLATED)
        cumulative += step.value.toBigInteger()
    }
    val setup = steps.filter { it.deployment?.predictedAddress == null }
    val probeSteps = setup.map { step ->
        val evidence = requireNotNull(step.deployment)
        NativeTransferStep("contract_call", evidence.factory, "0", DeploymentRuntime.encodeCall(
            "assertState", listOf("address", "bytes", "bytes"),
            listOf(requireNotNull(evidence.probeTarget), evidence.probe, evidence.expected),
        ), gas = DeploymentRuntime.DEPLOYMENT_GAS, deployment = true)
    }
    return simulator.replay(intent.chainId).open(intent.copy(steps = intent.steps + probeSteps)).use { session ->
        var primaryReport: com.ethereumagent.simulator.contract.SimulationReport? = null
        for (step in steps) {
            val report = session.runStep(step.stepIndex)
            val facts = report.steps.last()
            if (!report.outcome.allSucceeded) {
                return@use rejected(step.stepIndex, facts.reasonCode ?: "DEPLOYMENT_FAILED", "simulation", ExecutionStepStatus.FAILED)
            }
            val post = policy.post(facts.estimatedGasCost)
            if (post != null) return@use rejected(step.stepIndex, post, "post_policy", ExecutionStepStatus.POLICY_VIOLATED)
            val predicted = step.deployment?.predictedAddress
            if (predicted != null && !facts.output.equals("0x" + predicted.drop(2).padStart(64, '0'), true)) {
                return@use rejected(step.stepIndex, "DEPLOYMENT_ADDRESS_MISMATCH", "simulation", ExecutionStepStatus.FAILED)
            }
            primaryReport = report
        }
        for ((index, step) in setup.withIndex()) {
            if (!session.runStep(steps.size + index + 1).outcome.allSucceeded) {
                return@use rejected(step.stepIndex, "DEPLOYMENT_PROBE_FAILED", "simulation", ExecutionStepStatus.FAILED)
            }
        }
        PolicySimulation(requireNotNull(primaryReport), steps.map { SimulationStepDecision(it.stepIndex, "passed") })
    }
}
