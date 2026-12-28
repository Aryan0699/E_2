package com.ethereumagent.agent.testclient

import android.content.Context
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.ContractCall
import com.ethereumagent.tools.core.DeploymentEvidence
import com.ethereumagent.tools.core.DeploymentFactory
import com.ethereumagent.tools.core.DeploymentRuntime
import com.ethereumagent.tools.core.ProposalStep
import kotlinx.serialization.json.*

internal data class DeploymentInput(val index: Int, val name: String, val type: String, val automatic: Boolean)

internal class ContractDeployment(
    private val context: Context,
    private val runtime: DeploymentRuntime,
    private val pipeline: ContractPipeline,
) {
    suspend fun review(
        call: ToolCallContext,
        original: ContractJob,
        chain: Long,
        values: Map<Int, String>,
    ): ContractJob {
        if (original.status != "compiled" || original.data.obj("report") == null) {
            throw ContractUnavailable("A compiled and scanned artifact is required.")
        }
        val factory = factory(chain)
        val sender = runtime.account(call, chain)
        runtime.verifyFactory(chain, factory)
        if (original.data.text("kind") == "proxy") {
            val address = values[0]?.trim()?.takeUnless { it.equals("me", true) }
                ?: throw ContractUnavailable("What contract address should the proxy use as its implementation?")
            runtime.verifyProxyImplementation(chain, address, original.data.obj("options")?.text("proxyType") == "uups")
        }
        val steps = plan(original, factory, sender, values)
        val job = original.with("selectedChain" to JsonPrimitive(chain), "selectedWallet" to JsonPrimitive(sender),
            "plan" to Json.encodeToJsonElement(steps), "constructorInputs" to buildJsonObject {
                values.forEach { (index, value) -> put(index.toString(), value) }
            })
        pipeline.save(call.userId, call.chatSessionId, job)
        val result = runtime.review(call, chain, sender, steps)
        return job.with("execution" to result).status("compiled",
            when {
                result.text("reasonCode") != null -> "Deployment stopped (${result.text("reasonCode")}). Check Activity."
                result["alreadyConfirmed"]?.jsonPrimitive?.booleanOrNull == true -> "This deployment is already confirmed."
                result["success"]?.jsonPrimitive?.booleanOrNull == true -> "Deployment submitted. See Activity for per-step status."
                else -> "Deployment did not submit. Check Activity and your wallet."
            },
        ).also { pipeline.save(call.userId, call.chatSessionId, it) }
    }

    private val factoryArtifact: JsonObject by lazy {
        context.assets.open("contract-toolchain/factory.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
    }

    private fun factoryOverride(chain: Long) = when (chain) {
        SEPOLIA -> BuildConfig.CONTRACT_FACTORY_SEPOLIA
        1L -> BuildConfig.CONTRACT_FACTORY_MAINNET
        else -> throw ContractUnavailable("Choose Sepolia or Ethereum Mainnet.")
    }

    private fun factory(chain: Long): DeploymentFactory {
        val hash = requireNotNull(factoryArtifact.text("runtimeHash"))
        val address = factoryOverride(chain)
        return if (address.isNotBlank()) DeploymentFactory(address.lowercase(), hash)
        else DeploymentRuntime.bundledFactory(requireNotNull(factoryArtifact.text("creation")), hash)
    }

    suspend fun factoryStatus(chain: Long): String {
        if (runtime.factoryReady(chain, factory(chain))) return "ready"
        if (factoryOverride(chain).isNotBlank()) throw ContractUnavailable("The configured factory address has no code.")
        return "setup"
    }

    suspend fun setupFactory(call: ToolCallContext, job: ContractJob, chain: Long): ContractJob {
        if (factoryStatus(chain) == "ready") return job.status("compiled", "The CREATE2 factory is ready.")
        val sender = runtime.account(call, chain)
        val step = DeploymentRuntime.bootstrapFactoryStep(job.id,
            requireNotNull(factoryArtifact.text("creation")), requireNotNull(factoryArtifact.text("runtimeHash")))
        val result = runtime.review(call, chain, sender, listOf(step))
        val ready = runtime.factoryReady(chain, factory(chain))
        val message = when {
            ready -> "The CREATE2 factory is ready. Open Deploy to continue with your contract."
            result.text("reasonCode") != null -> "Factory setup stopped (${result.text("reasonCode")}). Check Activity."
            else -> "Factory setup did not complete. Check Activity and your wallet."
        }
        return job.status("compiled", message).also { pipeline.save(call.userId, call.chatSessionId, it) }
    }

    companion object {
        private val ZERO_ROLE = "0x" + "0".repeat(64)
        const val PROXY_ADMIN = -2
        fun needsProxyAdmin(job: ContractJob) = job.data.obj("options")?.text("upgradeable") == "transparent"
        fun plan(job: ContractJob, factory: DeploymentFactory, sender: String, arguments: Map<Int, String>): List<ProposalStep> {
            val steps = mutableListOf<ProposalStep>()
            val compiled = requireNotNull(job.data.obj("compiled"))
            val dependencies = job.data.obj("dependencies").orEmpty()
            val upgrade = job.data.obj("options")?.text("upgradeable")?.takeUnless { it == "none" }
            val hasTimelock = hasTimelock(job)
            val inputs = inputs(job)
            val owner = inputs.firstOrNull { it.name in setOf("initialOwner", "defaultAdmin") }?.let {
                arguments[it.index]?.takeUnless { value -> value.equals("me", true) }
            } ?: sender
            val ownerProbe = probe(job, owner)
            fun deploy(init: String, check: Pair<String, String> = "0x" to "0x"): String {
                val step = DeploymentRuntime.deployStep(steps.size + 1, job.id, factory, sender, init, check.first, check.second)
                steps += step
                return requireNotNull(step.deployment?.predictedAddress)
            }

            val timelock = if (hasTimelock) {
                val delay = arguments[-1]?.toBigIntegerOrNull()?.takeIf { it.signum() >= 0 }
                    ?: throw ContractUnavailable("Enter the Timelock delay in seconds.")
                val init = creation(dependencies["TimelockController"] as? JsonObject) +
                    DeploymentRuntime.encodeArguments(listOf("uint256", "address[]", "address[]", "address"), listOf(delay.toString(), "[]", "[]", sender)).drop(2)
                deploy(init, roleProbe(ZERO_ROLE, sender, true))
            } else null

            val values = inputs.map { field ->
                when {
                    field.name == "_timelock" && timelock != null -> timelock
                    field.automatic -> sender
                    else -> arguments[field.index]?.takeIf { it.isNotBlank() }
                        ?.let { if (it.equals("me", true) && field.type == "address") sender else it }
                        ?: throw ContractUnavailable("Enter ${field.name}.")
                }
            }
            val types = inputs.map { it.type }
            val target = if (upgrade != null) {
                val implementation = deploy(creation(compiled))
                val initialize = DeploymentRuntime.encodeCall("initialize", types, values)
                if (upgrade == "uups") {
                    deploy(creation(dependencies["ERC1967Proxy"] as? JsonObject) +
                        DeploymentRuntime.encodeArguments(listOf("address", "bytes"), listOf(implementation, initialize)).drop(2), ownerProbe)
                } else {
                    val proxyAdmin = arguments[PROXY_ADMIN]?.trim()?.takeIf(String::isNotBlank)
                        ?.let { if (it.equals("me", true)) sender else it }
                        ?: throw ContractUnavailable("Who should own the ProxyAdmin?")
                    deploy(creation(dependencies["TransparentUpgradeableProxy"] as? JsonObject) +
                        DeploymentRuntime.encodeArguments(listOf("address", "address", "bytes"), listOf(implementation, proxyAdmin, initialize)).drop(2), ownerProbe)
                }
            } else {
                deploy(creation(compiled) + DeploymentRuntime.encodeArguments(types, values).drop(2), ownerProbe)
            }
            if (timelock != null) {
                fun setup(name: String, role: String, address: String, expected: Boolean) {
                    val calldata = DeploymentRuntime.encodeCall(name, listOf("bytes32", "address"), listOf(role, address))
                    val (probe, result) = roleProbe(role, address, expected)
                    steps += ProposalStep(steps.size + 1, "contract_call", timelock, "0", calldata,
                        call = ContractCall("$name(bytes32,address)", listOf(role, address)),
                        deployment = DeploymentEvidence(job.id, factory.address, factory.codeHash,
                            probeTarget = timelock, probe = probe, expected = result, createdByPriorStep = 1),
                    )
                }
                listOf("PROPOSER_ROLE", "CANCELLER_ROLE", "EXECUTOR_ROLE").forEach {
                    setup("grantRole", DeploymentRuntime.hashText(it), target, true)
                }
                setup("renounceRole", ZERO_ROLE, sender, false)
            }
            return steps
        }

        private fun probe(job: ContractJob, sender: String): Pair<String, String> {
            val functions = abi(job).filter { it.text("type") == "function" }
            if (functions.any { it.text("name") == "owner" && it.items("inputs").isEmpty() }) {
                return DeploymentRuntime.encodeCall("owner", emptyList(), emptyList()) to DeploymentRuntime.encodeArguments(listOf("address"), listOf(sender))
            }
            if (functions.any { it.text("name") == "hasRole" && it.items("inputs").map { arg -> arg.jsonObject.text("type") } == listOf("bytes32", "address") }) {
                return roleProbe(ZERO_ROLE, sender, true)
            }
            if (functions.any { it.text("name") == "name" && it.items("inputs").isEmpty() }) {
                return DeploymentRuntime.encodeCall("name", emptyList(), emptyList()) to DeploymentRuntime.encodeArguments(listOf("string"),
                    // name() returns the token name option, which can differ from the contract identifier ("gold" vs "Gold").
                    listOf(job.data.obj("options")?.text("name") ?: job.name))
            }
            return "0x" to "0x"
        }

        private fun roleProbe(role: String, address: String, present: Boolean) =
            DeploymentRuntime.encodeCall("hasRole", listOf("bytes32", "address"), listOf(role, address)) to
                DeploymentRuntime.encodeArguments(listOf("bool"), listOf(present.toString()))

        private fun creation(artifact: JsonObject?): String {
            val bytecode = artifact?.obj("evm")?.obj("bytecode")?.text("object") ?: throw ContractUnavailable("Creation bytecode is missing.")
            if (!bytecode.matches(Regex("[0-9a-fA-F]+"))) throw ContractUnavailable("The artifact requires unsupported library linking.")
            return "0x$bytecode"
        }

        fun hasTimelock(job: ContractJob) = job.data.obj("dependencies")?.obj("TimelockController") != null
        fun inputs(job: ContractJob): List<DeploymentInput> {
            val upgrade = job.data.obj("options")?.text("upgradeable")?.takeUnless { it == "none" }
            val item = abi(job).singleOrNull {
                if (upgrade == null) it.text("type") == "constructor" else it.text("name") == "initialize"
            }
            return item?.items("inputs").orEmpty().filterIsInstance<JsonObject>().mapIndexed { index, input ->
                val name = input.text("name").orEmpty()
                val type = abiType(input)
                val automatic = type == "address" && name == "_timelock" && hasTimelock(job)
                DeploymentInput(index, name.ifBlank { "Argument ${index + 1}" }, type, automatic)
            }
        }

        private fun abi(job: ContractJob) = job.data.obj("compiled")?.items("abi").orEmpty().filterIsInstance<JsonObject>()
        private fun abiType(input: JsonObject): String {
            val type = requireNotNull(input.text("type"))
            if (!type.startsWith("tuple")) return type
            return input.items("components").joinToString(",", "(", ")") { abiType(it.jsonObject) } + type.removePrefix("tuple")
        }
    }
}

