package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/**
 * The firewall vault reveals exactly what the user typed. `resolve` must turn that into a value the
 * other tools accept, or report UNRESOLVED; it must never store text that later fails in build_txn.
 */
class ResolveRevealedValueTest {
    private val context = ToolCallContext("user", "session", turnId = "p1")
    private val address = "0xca2617c0c16a78dc0b29ca72a88785e5797ae61f"
    private val hash = "0x" + "ab".repeat(32)

    /** Stands in for the firewall vault. */
    private fun vault(vararg typed: Pair<String, String>) = object : ResolutionProvider {
        override suspend fun resolve(tag: String, value: String, context: ToolCallContext) =
            typed.toMap()[value]?.let { ResolvedValue(it, "firewall_vault") }
    }
    private val ensCalls = mutableListOf<String>()
    private val ens = EnsPort { name -> ensCalls += name; if (name == "victor.eth") address else null }

    private class Run(val out: JsonObject, val stored: String?)

    private suspend fun resolve(providers: List<ResolutionProvider>, placeholder: String, tag: String): Run {
        val store = InMemoryReferenceStore()
        val out = AgentTools.create(store.ports().copy(resolutionProviders = providers, ens = ens))
            .invoke("resolve", buildJsonObject { put("placeholder", placeholder); put("tag", tag) }, context)
            .let { ((it as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject }
        return Run(out, out["resolvedPlaceholder"]?.jsonPrimitive?.content?.let { store.value(context, it) })
    }
    private val Run.status get() = out["status"]!!.jsonPrimitive.content

    @Test fun ensPlaceholderResolvesToItsAddress() = runTest {
        val run = resolve(listOf(vault("<Placeholder_ens_1>" to "Victor.ETH")), "<Placeholder_ens_1>", "ethereum_name")
        assertEquals("SUCCESS", run.status)
        assertEquals("ens", run.out["resolver"]!!.jsonPrimitive.content)
        assertEquals(address, run.stored)
        assertEquals(listOf("victor.eth"), ensCalls)
    }

    @Test fun plainEnsNameResolvesToo() = runTest {
        val run = resolve(emptyList(), "victor.eth", "ethereum_name")
        assertEquals(address, run.stored)
    }

    @Test fun unknownEnsNameIsUnresolvedNeverTheName() = runTest {
        val run = resolve(listOf(vault("<Placeholder_ens_1>" to "nobody.eth")), "<Placeholder_ens_1>", "ethereum_name")
        assertEquals("UNRESOLVED", run.status)
        assertNull(run.stored)
    }

    @Test fun addressTypedWithoutPrefixGetsIt() = runTest {
        val run = resolve(listOf(vault("<Placeholder_address_1>" to address.removePrefix("0x").uppercase())), "<Placeholder_address_1>", "public_address")
        assertEquals("0x" + address.removePrefix("0x").uppercase(), run.stored)
    }

    @Test fun hashWithUppercasePrefixIsNormalized() = runTest {
        val run = resolve(listOf(vault("<Placeholder_hash_1>" to "0X" + hash.drop(2))), "<Placeholder_hash_1>", "transaction_hash")
        assertEquals(hash, run.stored)
    }

    @Test fun amountsAreStoredAsPlainDecimals() = runTest {
        for ((typed, expected) in listOf("1,000" to "1000", "5e-3" to "0.005", "+2.50" to "2.5", ".5" to "0.5")) {
            val run = resolve(listOf(vault("<Placeholder_val_1>" to typed)), "<Placeholder_val_1>", "number")
            assertEquals(typed, expected, run.stored)
        }
    }

    @Test fun contactNameWithoutSavedAddressIsUnresolved() = runTest {
        val run = resolve(listOf(vault("<Placeholder_PERSON_1>" to "Alice")), "<Placeholder_PERSON_1>", "contact_name")
        assertEquals("UNRESOLVED", run.status)
    }

    @Test fun resolvedAddressWorksInBuildTxn() = runTest {
        val store = InMemoryReferenceStore(); val txs = InMemoryTransactionStore()
        val tools = AgentTools.create(store.ports().copy(resolutionProviders = listOf(vault("<Placeholder_ens_1>" to "victor.eth")), ens = ens, transactions = txs))
        val ref = (tools.invoke("resolve", buildJsonObject { put("placeholder", "<Placeholder_ens_1>"); put("tag", "ethereum_name") }, context) as ToolOutcome.Success)
            .let { (it.output as ToolOutput.Json).value.jsonObject["resolvedPlaceholder"]!!.jsonPrimitive.content }
        val built = tools.invoke("build_txn", buildJsonObject { put("to", ref); put("value", "0.001"); put("chain_id", 1) }, context)
        assertTrue(built.toString(), built is ToolOutcome.Success)
        assertEquals(address, txs.allProposals().single().steps.single().to.lowercase())
    }

    @Test fun brokenRowFromAnOlderVersionIsResolvedAgain() = runTest {
        val store = InMemoryReferenceStore()
        store.save(context, StoredResolution("<Placeholder_ens_1>", "ethereum_name", "victor.eth", "<ResolvedOld1>", "firewall_vault"))
        val out = AgentTools.create(store.ports().copy(resolutionProviders = listOf(vault("<Placeholder_ens_1>" to "victor.eth")), ens = ens))
            .invoke("resolve", buildJsonObject { put("placeholder", "<Placeholder_ens_1>"); put("tag", "ethereum_name") }, context)
            .let { ((it as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject }
        assertEquals(address, store.value(context, out["resolvedPlaceholder"]!!.jsonPrimitive.content))
    }
}
