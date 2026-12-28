package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AgentToolsTest {
    private val context = ToolCallContext("user", "session")

    @Test fun registryContainsTheSpecifiedToolsAndNoExtract() {
        val registry = AgentTools.create(fakePorts())
        assertEquals(14, registry.descriptors().size)
        assertFalse(registry.descriptors().any { it.name == "propose_transaction" || it.name == "simulate_transaction" })
        assertEquals(AgentTools.names, registry.descriptors().map { it.name })
        assertFalse(registry.descriptors().any { it.name == "extract" })
        assertEquals(listOf("read_chain"), registry.descriptors(setOf("read_chain")).map { it.name })
    }

    @Test fun smartBuilderEncodesTransferDeterministically() = runTest {
        val store = InMemoryReferenceStore()
        val tools = AgentTools.create(store.ports().copy(transactions = InMemoryTransactionStore(), explorer = FakeAbiExplorer()))
        tools.invoke("get_abi", buildJsonObject { put("contract_address", "0x1111111111111111111111111111111111111111"); put("tag", 0); put("chain_id", 11155111) }, context)
        val outcome = tools.invoke("build_smart_txn", buildJsonObject {
            put("to", "0x1111111111111111111111111111111111111111"); put("value", JsonNull); put("chain_id", 11155111)
            put("function_name", "transfer"); put("input_types", buildJsonArray { add("address"); add("uint256") })
            put("output_types", buildJsonArray { add("bool") })
            put("parameters", buildJsonArray { add("0x2222222222222222222222222222222222222222"); add("5") })
        }, context) as ToolOutcome.Success
        val data = store.valueOf(context, (outcome.output as ToolOutput.Json).value.jsonObject["data"]!!.jsonPrimitive.content)!!
        assertTrue(data.startsWith("0xa9059cbb")); assertEquals(2 + 8 + 128, data.length)
    }

    @Test fun unknownFieldsAreRejected() = runTest {
        val outcome = AgentTools.create(fakePorts()).invoke("build_txn", buildJsonObject {
            put("to", "0x1111111111111111111111111111111111111111"); put("value", "1"); put("chain_id", 1); put("privateKey", "secret")
        }, context) as ToolOutcome.Failure
        assertEquals("INVALID_INPUT", outcome.error.code); assertFalse(outcome.error.message.contains("secret"))
    }

    @Test fun eventLogsResolveRelativeRangeAgainstOneHead() = runTest {
        val methods = mutableListOf<String>()
        val rpc = chainReadPort { chain, method, params ->
            assertEquals(1L, chain)
            methods += method
            if (method == "eth_blockNumber") JsonPrimitive("0x100")
            else {
                val filter = params.jsonArray.single().jsonObject
                assertEquals(JsonPrimitive("0xce"), filter["fromBlock"])
                assertEquals(JsonPrimitive("0x100"), filter["toBlock"])
                JsonArray(emptyList())
            }
        }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val outcome = tools.invoke("read_chain", buildJsonObject {
            put("operation", "event_logs")
            put("chain_id", 1)
            put("from_block", "latest-50")
            put("to_block", "latest")
        }, context)
        assertTrue(outcome is ToolOutcome.Success)
        assertEquals(listOf("eth_blockNumber", "eth_getLogs"), methods)
    }

    @Test fun eventLogsRejectInvalidFiltersBeforeCallingRpc() = runTest {
        val rpc = chainReadPort { _, _, _ -> error("Invalid filters must not reach the RPC.") }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val invalidFilters = listOf(
            mapOf("from_block" to JsonPrimitive("latest+50")),
            mapOf("from_block" to JsonPrimitive("100"), "to_block" to JsonPrimitive("0x63")),
            mapOf("topics" to JsonArray(listOf(JsonPrimitive("0x12")))),
        )
        for (filter in invalidFilters) {
            val outcome = tools.invoke("read_chain", buildJsonObject {
                put("operation", "event_logs")
                put("chain_id", 1)
                filter.forEach { (field, value) -> put(field, value) }
            }, context) as ToolOutcome.Failure
            assertEquals("INVALID_INPUT", outcome.error.code)
        }
    }

    @Test fun storageReadNormalizesSlotAndBlockQuantities() = runTest {
        val rpc = chainReadPort { _, method, params ->
            assertEquals("eth_getStorageAt", method)
            assertEquals(JsonPrimitive("0xa"), params.jsonArray[1])
            assertEquals(JsonPrimitive("0x64"), params.jsonArray[2])
            JsonPrimitive("0x" + "0".repeat(64))
        }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val outcome = tools.invoke("read_chain", buildJsonObject {
            put("operation", "storage_read")
            put("chain_id", 1)
            put("contract_address", "0x1111111111111111111111111111111111111111")
            put("block_reference", "100")
            put("slot", "0x000A")
        }, context)
        assertTrue(outcome is ToolOutcome.Success)
    }

    @Test fun eventLogsReturnTheFirstMaxLogsAndSayWhenMoreMatched() = runTest {
        val log = buildJsonObject { put("logIndex", "0x1") }
        val rpc = chainReadPort { _, _, _ -> JsonArray(List(5) { log }) }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val outcome = tools.invoke("read_chain", buildJsonObject {
            put("operation", "event_logs"); put("chain_id", 1); put("from_block", "0x1"); put("to_block", "0x2"); put("max_logs", 2)
        }, context) as ToolOutcome.Success
        val data = (outcome.output as ToolOutput.Json).value.jsonObject["data"]!!.jsonObject
        assertEquals(2, data["logs"]!!.jsonArray.size)
        assertEquals(JsonPrimitive(true), data["truncated"])
        assertEquals(JsonPrimitive(2), data["logs_count"])
    }

    @Test fun storageReadAcceptsADecimalSlot() = runTest {
        val rpc = chainReadPort { _, _, params ->
            assertEquals(JsonPrimitive("0xa"), params.jsonArray[1])
            JsonPrimitive("0x" + "0".repeat(64))
        }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val outcome = tools.invoke("read_chain", buildJsonObject {
            put("operation", "storage_read"); put("chain_id", 1)
            put("contract_address", "0x1111111111111111111111111111111111111111"); put("slot", "10")
        }, context)
        assertTrue(outcome is ToolOutcome.Success)
    }

    @Test fun calculatorNeverReturnsTheNumericValue() = runTest {
        var savedValue: String? = null
        val resolutions = object : ResolutionRepository {
            override suspend fun find(context: ToolCallContext, placeholder: String, tag: String) = null
            override suspend fun save(context: ToolCallContext, resolution: StoredResolution) = Unit
            override suspend fun value(context: ToolCallContext, reference: String) = if (reference == "<Number1>") "4" else null
            override suspend fun findByValue(context: ToolCallContext, value: String) = null
        }
        val calculators = object : CalculatorRepository {
            override suspend fun get(context: ToolCallContext, reference: String) = null
            override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) { savedValue = value }
        }
        val outcome = AgentTools.create(fakePorts().copy(resolutions = resolutions, calculators = calculators)).invoke(
            "reference_calculator", buildJsonObject { put("expression", "<Number1> * <Number1>") }, context,
        ) as ToolOutcome.Success
        assertEquals("16", savedValue)
        // No output field carries the value (the reference id is random and may itself contain "16").
        val output = (outcome.output as ToolOutput.Json).value.jsonObject
        assertFalse(output.values.any { it.jsonPrimitive.content == "16" })
        assertTrue(output["reference"]!!.jsonPrimitive.content.startsWith("calc_"))
    }

    @Test fun successfulResolveDoesNotReportAnUnresolvedReason() = runTest {
        val ports = fakePorts().copy(resolutionProviders = listOf(LiteralResolutionProvider()))
        val outcome = AgentTools.create(ports).invoke("resolve", buildJsonObject { put("placeholder", "0.5"); put("tag", "number") }, context)
        val json = ((outcome as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
        assertEquals("SUCCESS", json["status"]!!.jsonPrimitive.content)
        assertTrue("resolvedPlaceholder" in json)
        assertFalse("unresolvedReason" in json)
    }

    @Test fun unresolvedResolveReportsAReasonOnly() = runTest {
        val outcome = AgentTools.create(fakePorts()).invoke("resolve", buildJsonObject { put("placeholder", "nobody"); put("tag", "contact_name") }, context)
        val json = ((outcome as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
        assertEquals("UNRESOLVED", json["status"]!!.jsonPrimitive.content)
        assertTrue("unresolvedReason" in json)
        assertFalse("resolvedPlaceholder" in json)
    }

    @Test fun getAbiPreservesSpecificExplorerErrors() = runTest {
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long) = throw ToolException("INTERNAL_ERROR", "Explorer access is not configured.")
            override suspend fun abi(address: String, chainId: Long): String = throw ToolException("CONTRACT_NOT_VERIFIED", "The contract is not verified.")
        }
        val outcome = AgentTools.create(fakePorts().copy(explorer = explorer)).invoke("get_abi", buildJsonObject {
            put("contract_address", "0x1111111111111111111111111111111111111111"); put("tag", 1)
        }, context)
        assertEquals("CONTRACT_NOT_VERIFIED", (outcome as ToolOutcome.Failure).error.code)
    }

    @Test fun getAbiStillReportsUnparseableAbiAsInvalid() = runTest {
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long) = throw ToolException("INTERNAL_ERROR", "unused")
            override suspend fun abi(address: String, chainId: Long) = "not json"
        }
        val outcome = AgentTools.create(fakePorts().copy(explorer = explorer)).invoke("get_abi", buildJsonObject {
            put("contract_address", "0x1111111111111111111111111111111111111111"); put("tag", 1)
        }, context)
        assertEquals("The explorer returned an invalid ABI.", (outcome as ToolOutcome.Failure).error.message)
    }

    // ---------------------------------------------------------------- read_chain selectors

    @Test fun readChainTreatsAnActionThatNamesIncludeOptionsAsInclude() = runTest {
        val methods = mutableListOf<String>()
        val rpc = chainReadPort { _, method, _ -> methods += method; JsonPrimitive("0x1") }
        val outcome = AgentTools.create(fakePorts().copy(chainReads = rpc)).invoke("read_chain", buildJsonObject {
            put("operation", "account_read"); put("chain_id", 1)
            put("address", "0x1111111111111111111111111111111111111111"); put("action", "balance")
        }, context)
        assertTrue(outcome is ToolOutcome.Success)
        assertEquals(listOf("eth_getBalance"), methods)
    }

    @Test fun readChainRejectionNamesTheAcceptedFields() = runTest {
        val rpc = chainReadPort { _, _, _ -> error("rejected calls must not reach the RPC") }
        val tools = AgentTools.create(fakePorts().copy(chainReads = rpc))
        val wrongField = tools.invoke("read_chain", buildJsonObject {
            put("operation", "account_read"); put("chain_id", 1)
            put("address", "0x1111111111111111111111111111111111111111"); put("function_name", "balanceOf")
        }, context) as ToolOutcome.Failure
        assertTrue(wrongField.error.message, wrongField.error.message.contains("accepts:") && wrongField.error.message.contains("include takes"))
        // An action that is not an include option is still an error, not silently dropped.
        val wrongAction = tools.invoke("read_chain", buildJsonObject {
            put("operation", "account_read"); put("chain_id", 1)
            put("address", "0x1111111111111111111111111111111111111111"); put("action", "transfer")
        }, context) as ToolOutcome.Failure
        assertEquals("INVALID_INPUT", wrongAction.error.code)
    }

    // ---------------------------------------------------------------- calculator constants

    private fun calculator(values: Map<String, String>, saved: (String) -> Unit): AgentToolRegistry {
        val resolutions = object : ResolutionRepository {
            override suspend fun find(context: ToolCallContext, placeholder: String, tag: String) = null
            override suspend fun save(context: ToolCallContext, resolution: StoredResolution) = Unit
            override suspend fun value(context: ToolCallContext, reference: String) = values[reference]
            override suspend fun findByValue(context: ToolCallContext, value: String) = null
        }
        val calculators = object : CalculatorRepository {
            override suspend fun get(context: ToolCallContext, reference: String) = null
            override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) = saved(value)
        }
        return AgentTools.create(fakePorts().copy(resolutions = resolutions, calculators = calculators))
    }

    @Test fun calculatorAcceptsUnitScalingConstants() = runTest {
        var result: String? = null
        val tools = calculator(mapOf("<Wei1>" to "1500000000000000000", "<Rate1>" to "0.25")) { result = it }
        for ((expression, expected) in listOf(
            "<Wei1> / 10^18" to "1.5", "<Wei1> / 1e18" to "1.5", "<Wei1> / 1000000000000000000" to "1.5",
            "<Rate1> * 100" to "25", "<Rate1> * 10000" to "2500", "(<Wei1> / 10 ^ 9) / 1e9" to "1.5",
        )) {
            assertTrue(expression, tools.invoke("reference_calculator", buildJsonObject { put("expression", expression) }, context) is ToolOutcome.Success)
            assertEquals(expression, expected, result)
        }
    }

    @Test fun calculatorShowsTheOutcomeOfATopLevelComparisonOnly() = runTest {
        // MS-04: "if my balance is above 5 ETH, send 1 ETH" with a 1 ETH balance must be decidable by the model.
        val tools = calculator(mapOf("<Balance1>" to "1000000000000000000", "<Five1>" to "5")) { }
        suspend fun output(expression: String): JsonObject {
            val outcome = tools.invoke("reference_calculator", buildJsonObject { put("expression", expression) }, context)
            if (outcome is ToolOutcome.Failure) fail("$expression -> ${outcome.error}")
            return ((outcome as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
        }
        assertEquals(false, output("<Balance1> > (<Five1> * 10^18)")["result"]!!.jsonPrimitive.boolean)
        assertEquals(true, output("<Balance1> <= <Five1> * 10^18")["result"]!!.jsonPrimitive.boolean)
        assertEquals(true, output("(<Balance1> / 10^18) != <Five1>")["result"]!!.jsonPrimitive.boolean)
        // `<` and `<=` are operators, not the start of a placeholder (AMB-018's failed comparisons).
        assertEquals(true, output("<Balance1> < <Five1> * 10^18")["result"]!!.jsonPrimitive.boolean)
        assertEquals(false, output("<Five1> * 10^18<<Balance1>")["result"]!!.jsonPrimitive.boolean)
        // Arithmetic, and a comparison nested inside arithmetic, still return only the opaque reference.
        assertNull(output("<Balance1> / 10^18")["result"])
        assertNull(output("(<Balance1> > <Five1>) * <Balance1>")["result"])
    }

    @Test fun calculatorStillRejectsOtherRawNumbers() = runTest {
        val tools = calculator(mapOf("<Number1>" to "4")) { }
        for (expression in listOf("<Number1> * 2", "<Number1> * 0.5", "<Number1> + 0", "<Number1> * 10^100", "<Number1> * 1e99", "<Number1> * 1.0e18", "<Number1> * 020")) {
            val outcome = tools.invoke("reference_calculator", buildJsonObject { put("expression", expression) }, context)
            assertEquals(expression, "INVALID_INPUT", (outcome as ToolOutcome.Failure).error.code)
        }
    }

    // ---------------------------------------------------------------- get_abi proxies

    private val proxyShellAbi = """[{"type":"function","name":"upgradeTo","inputs":[{"name":"i","type":"address"}],"outputs":[],"stateMutability":"nonpayable"},
        {"type":"function","name":"implementation","inputs":[],"outputs":[{"name":"","type":"address"}],"stateMutability":"view"}]"""
    private val proxy = "0x1111111111111111111111111111111111111111"
    private val logic = "0x43506849d7c04f9138d1a2050bbf3a0c054402dd"

    private suspend fun writeFunctions(tools: AgentToolRegistry, address: String, chain: Long = 1): List<String> {
        val outcome = tools.invoke("get_abi", buildJsonObject { put("contract_address", address); put("tag", 0); put("chain_id", chain) }, context)
        return ((outcome as ToolOutcome.Success).output as ToolOutput.Json).value.jsonArray.map { it.jsonObject["name"]!!.jsonPrimitive.content }
    }

    @Test fun getAbiFollowsLegacyZeppelinOsProxies() = runTest {
        val rpc = chainReadPort { _, method, params ->
            assertEquals("eth_getStorageAt", method)
            val slot = params.jsonArray[1].jsonPrimitive.content
            JsonPrimitive(if (slot == "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3") "0x" + "0".repeat(24) + logic.removePrefix("0x") else "0x" + "0".repeat(64))
        }
        val requested = mutableListOf<String>()
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long): ExplorerSource = error("not needed when a slot names the implementation")
            override suspend fun abi(address: String, chainId: Long): String { requested += address; return if (address == logic) ERC20_ABI.toString() else proxyShellAbi }
        }
        val names = writeFunctions(AgentTools.create(fakePorts().copy(chainReads = rpc, explorer = explorer)), proxy)
        assertEquals(listOf(logic), requested)
        assertTrue("transfer" in names)
    }

    @Test fun getAbiFollowsEip1967Beacons() = runTest {
        val beacon = "0x2222222222222222222222222222222222222222"
        val rpc = chainReadPort { _, method, params ->
            if (method == "eth_call") {
                assertEquals(beacon, params.jsonArray[0].jsonObject["to"]!!.jsonPrimitive.content)
                JsonPrimitive("0x" + "0".repeat(24) + logic.removePrefix("0x"))
            } else {
                val slot = params.jsonArray[1].jsonPrimitive.content
                JsonPrimitive(if (slot == "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50") "0x" + "0".repeat(24) + beacon.removePrefix("0x") else "0x" + "0".repeat(64))
            }
        }
        val explorer = FakeAbiExplorer()
        writeFunctions(AgentTools.create(fakePorts().copy(chainReads = rpc, explorer = explorer)), proxy)
        assertEquals(listOf(logic), explorer.abiRequests)
    }

    @Test fun getAbiAsksTheExplorerForProxiesOutsideStandardSlots() = runTest {
        val rpc = chainReadPort { _, _, _ -> JsonPrimitive("0x" + "0".repeat(64)) }
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long) = ExplorerSource(address, "contract P {}", "P", logic)
            override suspend fun abi(address: String, chainId: Long): String = if (address == logic) ERC20_ABI.toString() else proxyShellAbi
        }
        assertTrue("transfer" in writeFunctions(AgentTools.create(fakePorts().copy(chainReads = rpc, explorer = explorer)), proxy))
    }

    @Test fun getAbiGivesRegisteredTokensTheStandardFunctions() = runTest {
        // A registered token whose explorer ABI is only a proxy shell, with no chain access to follow the proxy.
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long): ExplorerSource = throw ToolException("UPSTREAM_ERROR", "down")
            override suspend fun abi(address: String, chainId: Long): String = proxyShellAbi
        }
        val names = writeFunctions(AgentTools.create(fakePorts().copy(explorer = explorer)), "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")
        assertTrue(names.containsAll(listOf("transfer", "approve", "transferFrom", "upgradeTo")))
        // An unregistered contract keeps exactly what the explorer returned.
        assertEquals(listOf("upgradeTo"), writeFunctions(AgentTools.create(fakePorts().copy(explorer = explorer)), proxy))
    }

    private fun chainReadPort(read: (Long, String, JsonElement) -> JsonElement): ChainReadPort = object : ChainReadPort {
        override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement = read(chainId, method, params)
    }

    private fun fakePorts(): ToolPorts {
        val refs = object : ContractReferenceRepository { override suspend fun addressFor(name: String) = null }
        val resolutions = object : ResolutionRepository {
            override suspend fun find(context: ToolCallContext, placeholder: String, tag: String) = null
            override suspend fun save(context: ToolCallContext, resolution: StoredResolution) = Unit
            override suspend fun value(context: ToolCallContext, reference: String) = null
            override suspend fun findByValue(context: ToolCallContext, value: String) = null
        }
        val calculators = object : CalculatorRepository {
            override suspend fun get(context: ToolCallContext, reference: String) = null
            override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) = Unit
        }
        return ToolPorts(refs, resolutions, calculators)
    }
}
