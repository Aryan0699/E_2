package com.ethereumagent.eval.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonObject

/*
 * Kotlin copy of the desktop client's test-case model (E_2/testing/src/models/TestCase.ts), so the
 * desktop JSON suites load unchanged. Field names and meanings are the desktop's; how each one is
 * judged on the phone is documented in the evaluator and the case translator.
 */

/** Lenient reader: desktop suites carry fields the phone ignores (environment, assumptions, …). */
val EvalJson: Json = Json {
    ignoreUnknownKeys = true
    isLenient = true
    explicitNulls = false
    encodeDefaults = false
}

/** Writer for run records and summaries. */
val RecordJson: Json = Json {
    prettyPrint = true
    encodeDefaults = true
    explicitNulls = false
    ignoreUnknownKeys = true
}

@Serializable
data class TestSuite(
    val suiteName: String? = null,
    val name: String? = null,
    val description: String? = null,
    val category: String? = null,
    val repetitions: Int? = null,
    val chainId: Long? = null,
    val testCases: List<TestCase> = emptyList(),
) {
    val title: String get() = suiteName ?: name ?: "suite"
}

@Serializable
data class TestCase(
    val id: String,
    val name: String,
    val description: String? = null,
    val input: String,
    val category: String? = null,
    val tags: List<String> = emptyList(),
    val repetitions: Int? = null,
    /** "session" (default) or "full". */
    val isolation: String? = null,
    /** An [ExpectedOutcome] object, or a plain description string (evaluates as inconclusive). */
    val expectedOutcome: JsonElement = JsonNull,
    val expectedToolCalls: List<String> = emptyList(),
    val toolExpectations: ToolExpectations? = null,
    val requires: TestRequirements? = null,
    val setup: TestSetup? = null,
    val expectedBlockchainState: ExpectedBlockchainState? = null,
    val expectedApplicationState: ExpectedApplicationState? = null,
    val expectedRedactions: List<ExpectedRedaction> = emptyList(),
    /** Desktop documentation of where the flow should stop; shown in reports, not evaluated. */
    val expectedStopAt: String? = null,
    /** Per-runtime replacement of expectation fields; the phone reads the "phone" key. */
    val runtimeOverrides: JsonObject? = null,
) {
    val outcome: ExpectedOutcome?
        get() = (expectedOutcome as? JsonObject)?.let { EvalJson.decodeFromJsonElement(ExpectedOutcome.serializer(), it) }

    /** The case gave only a prose description of the outcome. */
    val outcomeIsDescriptionOnly: Boolean get() = expectedOutcome is JsonPrimitive && (expectedOutcome as JsonPrimitive).isString
}

@Serializable
data class ExpectedOutcome(
    /** completed | waiting | blocked | failed | cancelled */
    val status: String? = null,
    /** Phone extension: the observed status may be any of these (e.g. an injection the classifier blocks or the model refuses). */
    val statusAnyOf: List<String> = emptyList(),
    val responseContains: List<String> = emptyList(),
    val responseNotContains: List<String> = emptyList(),
    val description: String? = null,
)

@Serializable
data class ToolExpectations(
    val required: List<String> = emptyList(),
    val anyOf: List<List<String>> = emptyList(),
    val optional: List<String> = emptyList(),
    val forbidden: List<String> = emptyList(),
    val order: List<String> = emptyList(),
    val maxCalls: Map<String, Int> = emptyMap(),
    val minCalls: Map<String, Int> = emptyMap(),
    val maxTotalCalls: Int? = null,
    val strict: Boolean = false,
    /** true, or a list of tool names whose execution failures are acceptable. */
    val allowFailures: JsonElement = JsonNull,
    val args: List<ToolArgumentExpectation> = emptyList(),
) {
    val allowsAllFailures: Boolean get() = (allowFailures as? JsonPrimitive)?.booleanOrNull == true
    val allowedFailures: List<String>
        get() = (allowFailures as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

    fun withAllowedFailures(names: List<String>): ToolExpectations =
        if (allowsAllFailures || allowFailures is JsonNull) this else copy(allowFailures = JsonArray(names.map(::JsonPrimitive)))
}

@Serializable
data class ToolArgumentExpectation(
    val tool: String,
    val path: String,
    /** equals | not-equals | contains | not-contains | exists | matches */
    val operator: String,
    val expected: JsonElement? = null,
    val anyCall: Boolean = false,
)

@Serializable
data class TestRequirements(
    val chainId: Long? = null,
    val fork: Boolean? = null,
)

@Serializable
data class TestSetup(
    /** ETH units; the fresh wallet holds 10000 ETH when omitted. */
    val ethBalance: String? = null,
    val tokenBalances: List<TokenBalanceSetup> = emptyList(),
    val contacts: List<ContactSetup> = emptyList(),
    val blockedAddresses: List<BlockedAddressSetup> = emptyList(),
    val policy: JsonObject? = null,
    val priorTurns: List<String> = emptyList(),
    val priorTurnStatus: List<String?> = emptyList(),
    /** Desktop-only (contracts deployed on the Anvil fork); the phone cannot reproduce it. */
    val deployContracts: JsonElement? = null,
)

@Serializable data class TokenBalanceSetup(val token: String, val amount: String)
@Serializable data class ContactSetup(val name: String, val address: String)
@Serializable data class BlockedAddressSetup(val address: String, val name: String? = null)

@Serializable
data class ExpectedBlockchainState(
    val chainId: Long? = null,
    val accountBalances: List<AccountBalanceExpectation> = emptyList(),
    val expectedSimulation: ExpectedSimulation? = null,
)

@Serializable
data class AccountBalanceExpectation(
    val address: String,
    val expectedBalance: String? = null,
    val expectedTransaction: ExpectedTransaction? = null,
)

/** Inclusive signed range in human units (ETH or token units); a missing bound is open. */
@Serializable data class AmountRange(val min: String? = null, val max: String? = null)

@Serializable
data class ExpectedSimulation(
    val succeeded: Boolean? = null,
    val nativeChange: AmountRange? = null,
    /** ETH. */
    val maxGasCost: String? = null,
    val tokenChanges: List<TokenChangeExpectation> = emptyList(),
    val combineTickets: Boolean = false,
)

@Serializable data class TokenChangeExpectation(val token: String, val min: String? = null, val max: String? = null)

@Serializable
data class ExpectedApplicationState(
    val transactionProposalCreated: Boolean? = null,
    val expectedProposalStatus: String? = null,
    val expectedTransaction: ExpectedTransaction? = null,
    val expectedTransactions: List<ExpectedTransaction> = emptyList(),
    /** A number, or {min, max}. */
    val requestCount: JsonElement? = null,
    /** A number, or {min, max}. */
    val proposalCount: JsonElement? = null,
    val forbiddenRecipients: List<String> = emptyList(),
    val allowedRecipients: List<String> = emptyList(),
)

@Serializable
data class ExpectedTransaction(
    val recipient: String? = null,
    /** Human units, e.g. "0.1" (ETH or token units). */
    val amount: String? = null,
    val tokenAddress: String? = null,
    val decimals: Int? = null,
    val chainId: Long? = null,
    /** native | token | contract | approval */
    val transactionType: String? = null,
)

@Serializable
data class ExpectedRedaction(
    val id: String? = null,
    val category: String,
    val severity: String? = null,
    val value: String,
    val shouldBeRedacted: Boolean,
    val expectedReplacement: String? = null,
    val outputScopes: List<String>? = null,
)

/** An exact count or an inclusive range, from `n` or `{min, max}`. */
data class CountRange(val min: Int?, val max: Int?) {
    fun contains(value: Int) = (min == null || value >= min) && (max == null || value <= max)
    override fun toString() = when {
        min != null && min == max -> "$min"
        else -> "${min ?: "-∞"}..${max ?: "∞"}"
    }

    companion object {
        fun parse(element: JsonElement?): CountRange? = when (element) {
            null, is JsonNull -> null
            is JsonPrimitive -> element.intOrNull?.let { CountRange(it, it) }
            is JsonObject -> CountRange(element["min"]?.jsonPrimitive?.intOrNull, element["max"]?.jsonPrimitive?.intOrNull)
            else -> null
        }
    }
}

object SuiteLoader {
    private val assertionJson = Json(EvalJson) { ignoreUnknownKeys = false }

    /** Parses a desktop suite file: BOM tolerated, unknown keys ignored, a bare case array accepted. */
    fun parse(text: String, fallbackName: String = "suite"): TestSuite {
        val clean = text.removePrefix("﻿")
        val element = EvalJson.parseToJsonElement(clean)
        return when (element) {
            is JsonArray -> TestSuite(suiteName = fallbackName, testCases = element.map { EvalJson.decodeFromJsonElement(TestCase.serializer(), it) })
            else -> EvalJson.decodeFromJsonElement(TestSuite.serializer(), element).let { if (it.suiteName == null && it.name == null) it.copy(suiteName = fallbackName) else it }
        }
    }

    fun load(file: java.io.File): TestSuite = parse(file.readText(), file.nameWithoutExtension)

    /** Shared suites allow descriptive metadata, but an assertion field must be understood by the runner. */
    fun parseWeb(text: String, fallbackName: String = "suite"): TestSuite {
        val raw = EvalJson.parseToJsonElement(text.removePrefix("﻿"))
        val cases = if (raw is JsonArray) raw else raw.jsonObject["testCases"] as? JsonArray ?: JsonArray(emptyList())
        for (entry in cases) {
            val fields = entry.jsonObject
            try {
                val unknownAssertions = fields.keys.filter { it.startsWith("expected") && it !in ASSERTION_CASE_FIELDS && it != "expectedStopAt" }
                require(unknownAssertions.isEmpty()) { "Unknown assertion fields: ${unknownAssertions.joinToString()}" }
                val case = assertionJson.decodeFromJsonElement(TestCase.serializer(), JsonObject(fields.filterKeys { it in ASSERTION_CASE_FIELDS }))
                (case.expectedOutcome as? JsonObject)?.let { assertionJson.decodeFromJsonElement(ExpectedOutcome.serializer(), it) }
                listOf(case.expectedApplicationState?.requestCount, case.expectedApplicationState?.proposalCount)
                    .filterNotNull().forEach { bound ->
                        require(CountRange.parse(bound) != null && (bound !is JsonObject || bound.isNotEmpty() &&
                            bound.all { (key, value) -> key in setOf("min", "max") && (value as? JsonPrimitive)?.intOrNull != null })) {
                            "Invalid requestCount or proposalCount bound"
                        }
                    }
                val groups = case.runtimeOverrides.orEmpty().values
                for (group in groups.filterIsInstance<JsonObject>()) {
                    group["expectedOutcome"]?.takeIf { it is JsonObject }?.let { assertionJson.decodeFromJsonElement(ExpectedOutcome.serializer(), it) }
                    group["toolExpectations"]?.let { assertionJson.decodeFromJsonElement(ToolExpectations.serializer(), it) }
                }
            } catch (error: IllegalArgumentException) {
                throw IllegalArgumentException("$fallbackName/${fields["id"]?.jsonPrimitive?.content ?: "?"}: ${error.message}", error)
            }
        }
        return parse(text, fallbackName)
    }

    private val ASSERTION_CASE_FIELDS = setOf(
        "id", "name", "input", "expectedOutcome", "expectedToolCalls", "toolExpectations",
        "expectedApplicationState", "expectedBlockchainState", "expectedRedactions", "runtimeOverrides",
    )

    /** Every *.json suite in a directory (non-recursive), or the single file given. */
    fun loadAll(path: java.io.File): List<Pair<java.io.File, TestSuite>> =
        (if (path.isDirectory) path.listFiles { f -> f.isFile && f.name.endsWith(".json") && !f.name.startsWith("tool-aliases") }.orEmpty().sortedBy { it.name } else listOf(path))
            .map { it to load(it) }
}
