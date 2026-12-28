package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ReferenceRedactionTest {
    private val context = ToolCallContext("user", "session")
    private val recipient = "0x000000000000000000000000000000000000dEaD"

    /** Simulates the firewall + resolve step: stores raw values under references and returns them. */
    private suspend fun InMemoryReferenceStore.seed(vararg values: Pair<String, String>): List<String> =
        values.mapIndexed { index, (tag, raw) ->
            "<ResolvedSeed$index>".also { save(context, StoredResolution("<Placeholder_x_$index>", tag, raw, it, "firewall_vault")) }
        }

    /** Tools wired with a transaction store, as build_txn now records into the prompt's proposal. */
    private fun InMemoryReferenceStore.withTransactions(transactions: InMemoryTransactionStore = InMemoryTransactionStore()) =
        AgentTools.create(ports().copy(transactions = transactions))
    private val ctx = context.copy(turnId = "prompt-1")
    private val success = buildJsonObject { put("success", true) }
    private fun buildArgs(to: String, value: String) = buildJsonObject { put("to", to); put("value", value); put("chain_id", 11155111) }

    private fun ToolOutcome.json(): JsonObject = ((this as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
    private fun JsonObject.str(key: String) = this[key]!!.jsonPrimitive.content

    @Test fun buildTxnResolvesReferencesAndReturnsOnlySuccess() = runTest {
        val store = InMemoryReferenceStore(); val transactions = InMemoryTransactionStore()
        val (to, value) = store.seed("public_address" to recipient, "number" to "0.25")
        val out = store.withTransactions(transactions).invoke("build_txn", buildArgs(to, value), ctx).json()

        assertEquals(success, out)
        val step = transactions.allProposals().single().steps.single()
        assertEquals(recipient, step.to) // the tool worked on raw values
        assertEquals("250000000000000000", step.value)
    }

    @Test fun buildTxnAcceptsCalculatorReferences() = runTest {
        val store = InMemoryReferenceStore()
        val (to, a, b) = store.seed("public_address" to recipient, "number" to "1.5", "number" to "0.5")
        val transactions = InMemoryTransactionStore()
        val tools = store.withTransactions(transactions)
        val calc = tools.invoke("reference_calculator", buildJsonObject { put("expression", "$a - $b") }, context).json().str("reference")
        assertEquals(success, tools.invoke("build_txn", buildArgs(to, calc), ctx).json())
        assertEquals("1000000000000000000", transactions.allProposals().single().steps.single().value)
    }

    @Test fun firewallPlaceholdersMustBeResolvedFirst() = runTest {
        val store = InMemoryReferenceStore()
        val tools = store.withTransactions()
        val failure = tools.invoke("build_txn", buildArgs("<Placeholder_address_1>", "1"), ctx) as ToolOutcome.Failure
        assertEquals("UNRESOLVED_PLACEHOLDER", failure.error.code)
        assertTrue(failure.error.hint.contains("tag=public_address"))

        val calc = tools.invoke("reference_calculator", buildJsonObject { put("expression", "<Placeholder_val_1> + <Placeholder_val_2>") }, context) as ToolOutcome.Failure
        assertEquals("UNRESOLVED_PLACEHOLDER", calc.error.code)
        assertTrue(calc.error.hint.contains("tag=number"))
    }

    @Test fun unknownReferencesAreNotFound() = runTest {
        val failure = InMemoryReferenceStore().withTransactions()
            .invoke("build_txn", buildArgs("<ResolvedNope>", "1"), ctx) as ToolOutcome.Failure
        assertEquals("REFERENCE_NOT_FOUND", failure.error.code)
    }

    @Test fun contractNamesAreLookedUpFromTheDatabase() = runTest {
        val store = InMemoryReferenceStore().apply { contracts["usdc"] = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" }
        val transactions = InMemoryTransactionStore()
        assertEquals(success, store.withTransactions(transactions).invoke("build_txn", buildArgs("USDC", "0.1"), ctx).json())
        assertEquals("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", transactions.allProposals().single().steps.single().to)
    }

    @Test fun registeredTokenSymbolsWorkDirectlyInBuildReadAndAbiTools() = runTest {
        val store = InMemoryReferenceStore()
        var queriedAddress: String? = null
        val rpc = object : ChainReadPort {
            override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement {
                queriedAddress = params.jsonArray[0].jsonPrimitive.content
                return JsonPrimitive("0x")
            }
        }
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long) = ExplorerSource(address, "contract Token {}", "Token")
            override suspend fun abi(address: String, chainId: Long) = "[]"
        }
        val transactions = InMemoryTransactionStore()
        val tools = AgentTools.create(store.ports().copy(transactions = transactions, chainReads = rpc, explorer = explorer))

        // build_txn accepts registered swap tokens even if ContractReferenceRepository is empty.
        assertEquals(success, tools.invoke("build_txn", buildArgs("DAI", "0.1").let { JsonObject(it + ("chain_id" to JsonPrimitive(1))) }, ctx).json())
        assertEquals(swapDeployment(1).token("DAI").address, transactions.allProposals().single().steps.single().to)

        // read_chain and get_abi accept token symbols and saved contract names.
        tools.invoke("read_chain", buildJsonObject {
            put("operation", "account_read"); put("chain_id", 1); put("address", "USDC"); put("include", buildJsonArray { add("code") })
        }, ctx).json()
        assertEquals(swapDeployment(1).token("USDC").address, queriedAddress)

        assertTrue(tools.invoke("get_abi", buildJsonObject {
            put("contract_address", "UNI"); put("tag", 1); put("chain_id", 1)
        }, ctx) is ToolOutcome.Success)
    }

    @Test fun smartBuilderResolvesParametersAndRedactsCalldata() = runTest {
        val store = InMemoryReferenceStore()
        val (token, holder, amount) = store.seed("public_address" to "0x1111111111111111111111111111111111111111", "public_address" to recipient, "number" to "5")
        val tools = AgentTools.create(store.ports().copy(transactions = InMemoryTransactionStore(), explorer = FakeAbiExplorer()))
        tools.invoke("get_abi", buildJsonObject { put("contract_address", token); put("tag", 0); put("chain_id", 11155111) }, context)
        val out = tools.invoke("build_smart_txn", buildJsonObject {
            put("to", token); put("value", JsonNull); put("function_name", "transfer"); put("chain_id", 11155111)
            put("input_types", buildJsonArray { add("address"); add("uint256") }); put("output_types", JsonNull)
            put("parameters", buildJsonArray { add(holder); add(amount) })
        }, context).json()
        assertEquals(token, out.str("to"))
        assertEquals("0", out.str("value"))
        val data = store.valueOf(context, out.str("data"))!!
        assertTrue(data.lowercase().contains(recipient.drop(2).lowercase()))
        assertNoRawValue(out.toString(), recipient.drop(2), "0x1111111111111111111111111111111111111111")
    }

    @Test fun readChainRedactsAddressesAndAmountsButKeepsCounters() = runTest {
        val store = InMemoryReferenceStore()
        val (address) = store.seed("public_address" to recipient)
        var queried: String? = null
        val rpc = object : ChainReadPort {
            override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement {
                queried = params.jsonArray[0].jsonPrimitive.content
                return when (method) {
                    "eth_getBalance" -> JsonPrimitive("0xde0b6b3a7640000")
                    "eth_getTransactionCount" -> JsonPrimitive("0x5")
                    else -> JsonPrimitive("0x")
                }
            }
        }
        val out = AgentTools.create(store.ports().copy(chainReads = rpc)).invoke("read_chain", buildJsonObject {
            put("operation", "account_read"); put("chain_id", 11155111); put("address", address)
        }, context).json()
        val data = out["data"]!!.jsonObject
        assertEquals(recipient, queried)
        assertEquals("1000000000000000000", store.valueOf(context, data.str("balance")))
        assertEquals("0x5", data.str("nonce"))
        assertEquals("0x", data.str("code"))
        assertEquals("eoa", data.str("code_classification"))
        assertNoRawValue(out.toString(), recipient, "0xde0b6b3a7640000", "1000000000000000000")
    }

    @Test fun readChainTransactionsRedactEveryAddressHashAndValue() = runTest {
        val store = InMemoryReferenceStore()
        val hash = "0x" + "ab".repeat(32)
        val (txRef) = store.seed("transaction_hash" to hash)
        val rpc = object : ChainReadPort {
            override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement = when (method) {
                "eth_getTransactionByHash" -> buildJsonObject {
                    put("hash", hash); put("from", recipient); put("to", "0x2222222222222222222222222222222222222222")
                    put("value", "0x2386f26fc10000"); put("input", "0xa9059cbb" + "00".repeat(64)); put("nonce", "0x1"); put("blockNumber", "0x10")
                }
                else -> buildJsonObject { put("status", "0x1"); put("logsBloom", "0x" + "00".repeat(256)) }
            }
        }
        val out = AgentTools.create(store.ports().copy(chainReads = rpc)).invoke("read_chain", buildJsonObject {
            put("operation", "transaction_read"); put("chain_id", 1); put("transaction_hash", txRef)
        }, context).json()
        val tx = out["data"]!!.jsonObject["transaction"]!!.jsonObject
        assertEquals(txRef, tx.str("hash"))
        assertEquals("10000000000000000", store.valueOf(context, tx.str("value")))
        assertEquals("0x1", tx.str("nonce"))
        assertNoRawValue(out.toString(), hash, recipient, "0x2222222222222222222222222222222222222222", "0x2386f26fc10000", "a9059cbb")
    }

    @Test fun fiatRateIsANumberReference() = runTest {
        val store = InMemoryReferenceStore()
        val ports = store.ports().copy(exchangeRates = ExchangeRatePort { base, target -> ExchangeRate(base, target, "3456.78") })
        val text = (AgentTools.create(ports).invoke("fiat_fetch", buildJsonObject { put("base_asset", "eth"); put("target_asset", "usd") }, context) as ToolOutcome.Success).output as ToolOutput.Text
        assertFalse(text.value.contains("3456"))
        val ref = ReferenceFormat.RESOLVED.find(text.value)!!.value
        assertEquals("3456.78", store.valueOf(context, ref))
    }

    @Test fun solidityAddressesAreRedactedInText() = runTest {
        val store = InMemoryReferenceStore()
        val explorer = object : ExplorerPort {
            override suspend fun source(address: String, chainId: Long) = ExplorerSource(address, "contract A { address constant OWNER = $recipient; }", "A")
            override suspend fun abi(address: String, chainId: Long) = "[]"
        }
        val (contract) = store.seed("public_address" to "0x1111111111111111111111111111111111111111")
        val text = (AgentTools.create(store.ports().copy(explorer = explorer)).invoke("get_sol_code", buildJsonObject { put("contract_address", contract) }, context) as ToolOutcome.Success).output as ToolOutput.Text
        assertTrue(text.value.contains("contract A"))
        assertTrue(text.value.contains(contract))
        assertNoRawValue(text.value, recipient, "0x1111111111111111111111111111111111111111")
    }

    @Test fun redactionIsScopedToTheSession() = runTest {
        val store = InMemoryReferenceStore()
        val pingAbi = """[{"type":"function","name":"ping","stateMutability":"nonpayable","inputs":[],"outputs":[]}]"""
        val tools = AgentTools.create(store.ports().copy(transactions = InMemoryTransactionStore(), explorer = FakeAbiExplorer(pingAbi)))
        for (session in listOf(context, ToolCallContext("user", "other-session"))) {
            tools.invoke("get_abi", buildJsonObject { put("contract_address", recipient); put("tag", 0); put("chain_id", 11155111) }, session)
        }
        val args = buildJsonObject {
            put("to", recipient); put("value", JsonNull); put("function_name", "ping"); put("chain_id", 11155111)
            put("input_types", JsonArray(emptyList())); put("output_types", JsonNull); put("parameters", JsonArray(emptyList()))
        }
        val first = tools.invoke("build_smart_txn", args, context).json().str("to")
        val again = tools.invoke("build_smart_txn", args, context).json().str("to")
        val other = tools.invoke("build_smart_txn", args, ToolCallContext("user", "other-session")).json().str("to")
        assertEquals(first, again)
        assertNotEquals(first, other)
        assertNull(store.valueOf(ToolCallContext("user", "other-session"), first))
    }

    private fun assertNoRawValue(output: String, vararg raw: String) =
        raw.forEach { assertFalse("output leaked $it: $output", output.contains(it, ignoreCase = true)) }
}
