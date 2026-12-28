package com.ethereumagent.tools.testclient

import android.content.Context
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.contract.RedactedEntity
import com.ethereumagent.firewall.ipc.BinderFirewallClient
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolErrorPayload
import com.ethereumagent.tools.contract.ToolOutcome
import com.ethereumagent.tools.contract.ToolOutput
import com.ethereumagent.tools.core.ConnectedAccount
import com.ethereumagent.tools.core.ConnectedAccountPort
import com.ethereumagent.tools.network.ToolNetworkConfig
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import com.ethereumagent.tools.runtime.AgentToolsRuntime
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

const val TAG = "AGENT_TOOLS"
const val SEPOLIA = 11_155_111L
const val TEST_USER = "android-test-user"

/**
 * Settings that the runtime's ports read at call time, so edits in the UI apply
 * to the next invocation without rebuilding the runtime.
 */
class LabSettings {
    @Volatile var sepoliaRpc = "https://gateway.tenderly.co/public/sepolia"
    @Volatile var mainnetRpc = "https://gateway.tenderly.co/public/mainnet"
    @Volatile var etherscanKey = BuildConfig.ETHERSCAN_API_KEY
    @Volatile var coinGeckoKey = BuildConfig.COINGECKO_API_KEY
    @Volatile var walletAddress = ""

    fun networkConfig() = ToolNetworkConfig.fromSettings(sepoliaRpc, mainnetRpc, etherscanKey, coinGeckoKey)
}

data class CallRecord(val tool: String, val ok: Boolean, val durationMs: Long, val output: String, val json: JsonElement?)

/** One firewall entity and what the resolve tool turned it into. */
data class EntityRow(
    val entity: RedactedEntity,
    val tag: String?,
    val resolvedPlaceholder: String? = null,
    val status: String = if (tag == null) "no matching resolve tag" else "pending",
)

class LabController(context: Context) : AutoCloseable {
    private val appContext = context.applicationContext
    val settings = LabSettings()
    val labDb = LabDatabase(appContext)
    val console = SqlConsole(appContext)
    private val firewall by lazy { BinderFirewallClient(appContext) }

    val runtime: AgentToolsRuntime = AgentToolsRuntime.create(
        context = appContext,
        networkConfig = ToolNetworkConfigProvider { settings.networkConfig() },
        resolutionProviders = listOf(FirewallVaultResolutionProvider { firewall }),
        connectedAccount = ConnectedAccountPort {
            settings.walletAddress.trim().takeIf { it.isNotEmpty() }?.let { ConnectedAccount("eoa", it) }
        },
    )
    val descriptors = runtime.registry.descriptors()

    // ---- shared UI state ----
    var chatSessionId by mutableStateOf(newSessionId())
    var busy by mutableStateOf(false)
    val history = mutableStateListOf<CallRecord>()

    // Firewall tab
    var firewallInput by mutableStateOf(
        "Send 0.25 ETH to 0x000000000000000000000000000000000000dEaD and then 2 ETH to 0x1000000000000000000000000000000000000000",
    )
    var firewallResponse by mutableStateOf<FirewallResponse?>(null)
    var firewallError by mutableStateOf<String?>(null)
    val entityRows = mutableStateListOf<EntityRow>()
    var calcResult by mutableStateOf<CallRecord?>(null)

    // DB tab
    var sql by mutableStateOf("SELECT name, type FROM sqlite_master WHERE type='table' UNION ALL SELECT name, 'lab table' FROM lab.sqlite_master WHERE type='table'")
    var queryResult by mutableStateOf<QueryResult?>(null)
    var queryError by mutableStateOf<String?>(null)

    fun newSession() {
        chatSessionId = newSessionId()
        firewallResponse = null; entityRows.clear(); calcResult = null
        Log.i(TAG, "[UI-02] new chat session")
    }

    private fun context() = ToolCallContext(TEST_USER, chatSessionId, settings.walletAddress.trim().ifEmpty { null })

    /** Invokes a tool, records the call in lab.tool_calls, and returns the record. */
    suspend fun invoke(tool: String, args: JsonObject): CallRecord {
        val session = chatSessionId
        Log.i(TAG, "[CALL-01] invoke $tool")
        val started = System.nanoTime()
        val outcome = runtime.registry.invoke(tool, args, context())
        val ms = (System.nanoTime() - started) / 1_000_000
        val record = when (outcome) {
            is ToolOutcome.Success -> {
                val json = (outcome.output as? ToolOutput.Json)?.value
                CallRecord(tool, true, ms, render(outcome.output), json)
            }
            is ToolOutcome.Failure -> CallRecord(tool, false, ms, PRETTY.encodeToString(ToolErrorPayload.serializer(), outcome.error), null)
        }
        Log.i(TAG, "[CALL-02] $tool ${if (record.ok) "SUCCESS" else "FAILURE"} in ${ms}ms")
        withContext(Dispatchers.IO) {
            runCatching { labDb.recordToolCall(session, tool, args.toString(), record.ok, record.output, ms) }
                .onFailure { Log.e(TAG, "[LAB-ERR] could not record tool call (${it.javaClass.simpleName})") }
        }
        history.add(0, record)
        return record
    }

    // ---- Firewall flow ----

    suspend fun runFirewall() {
        firewallError = null; firewallResponse = null; entityRows.clear(); calcResult = null
        val session = chatSessionId
        val text = firewallInput
        Log.i(TAG, "[FW-01] firewall process chars=${text.length}")
        val started = System.nanoTime()
        val response = try {
            firewall.process(FirewallRequest(UUID.randomUUID().toString(), session, text))
        } catch (error: Throwable) {
            firewallError = "Firewall daemon unavailable: ${error.message ?: error.javaClass.simpleName}. " +
                "Is firewall-daemon installed with the same debug signing key?"
            Log.e(TAG, "[FW-ERR] firewall unavailable (${error.javaClass.simpleName})")
            return
        }
        val ms = (System.nanoTime() - started) / 1_000_000
        firewallResponse = response
        response.error?.let { firewallError = "${it.code}: ${it.message}" }
        entityRows.addAll(response.entities.map { EntityRow(it, resolveTagFor(it.category)) })
        Log.i(TAG, "[FW-02] firewall done in ${ms}ms status=${response.modelStatus} entities=${response.entities.size}")
        withContext(Dispatchers.IO) {
            runCatching {
                labDb.recordFirewallRun(
                    session, text, response.processedText,
                    PRETTY_COMPACT.encodeToString(ListSerializer(RedactedEntity.serializer()), response.entities),
                    response.modelStatus.name, response.error?.let { "${it.code}: ${it.message}" }, ms,
                )
            }.onFailure { Log.e(TAG, "[LAB-ERR] could not record firewall run (${it.javaClass.simpleName})") }
        }
    }

    /** Runs the resolve tool for every firewall placeholder that has a matching tag. */
    suspend fun resolveAllEntities() {
        entityRows.indices.forEach { index ->
            val row = entityRows[index]
            val tag = row.tag ?: return@forEach
            val record = invoke("resolve", buildJsonObject { put("placeholder", row.entity.placeholder); put("tag", tag) })
            val json = record.json as? JsonObject
            val status = json?.get("status")?.jsonPrimitive?.contentOrNull ?: if (record.ok) "?" else "FAILURE"
            entityRows[index] = row.copy(
                resolvedPlaceholder = json?.get("resolvedPlaceholder")?.jsonPrimitive?.contentOrNull,
                status = "$status${json?.get("resolver")?.jsonPrimitive?.contentOrNull?.let { " via $it" } ?: ""}",
            )
        }
    }

    /** Sums every resolved numeric reference with the calculator tool (needs ≥ 1 resolved number). */
    suspend fun calculateOnResolvedNumbers() {
        val refs = entityRows.filter { it.tag == "number" }.mapNotNull { it.resolvedPlaceholder }
        if (refs.isEmpty()) {
            calcResult = CallRecord("reference_calculator", false, 0, "No resolved numeric references yet. Run \"Resolve all\" first.", null)
            return
        }
        val expression = refs.joinToString(" + ")
        calcResult = invoke("reference_calculator", buildJsonObject { put("expression", expression) })
    }

    // ---- DB console ----

    suspend fun runQuery(statement: String = sql) {
        queryError = null; queryResult = null
        Log.i(TAG, "[DB-01] query chars=${statement.length}")
        try {
            val result = withContext(Dispatchers.IO) { console.execute(statement) }
            queryResult = result
            Log.i(TAG, "[DB-02] query ok")
        } catch (error: Throwable) {
            queryError = error.message ?: error.javaClass.simpleName
            Log.e(TAG, "[DB-ERR] query failed (${error.javaClass.simpleName})")
        }
    }

    fun presetQueries(): List<Pair<String, String>> {
        val s = chatSessionId.replace("'", "''")
        return listOf(
            "Tables" to "SELECT name, type FROM sqlite_master WHERE type='table' UNION ALL SELECT name, 'lab table' FROM lab.sqlite_master WHERE type='table'",
            "Resolutions (session)" to "SELECT placeholder, tag, value, resolvedPlaceholder, resolver FROM tool_resolutions WHERE userId='$TEST_USER' AND sessionId='$s'",
            "Calculations (session)" to "SELECT reference, expression, value, datetime(createdAtMs/1000,'unixepoch') AS created FROM tool_calculations WHERE sessionId='$s' ORDER BY createdAtMs DESC",
            "Calc ⇐ firewall check" to
                "SELECT c.reference, c.expression, c.value AS calc_value, (SELECT group_concat(r.placeholder || '=' || r.value, ', ') FROM tool_resolutions r WHERE r.sessionId=c.sessionId AND instr(c.expression, r.resolvedPlaceholder) > 0) AS inputs FROM tool_calculations c WHERE c.sessionId='$s'",
            "Firewall runs" to "SELECT id, datetime(createdAtMs/1000,'unixepoch') AS at, processedText, entitiesJson, modelStatus, error, durationMs FROM lab.firewall_runs ORDER BY id DESC LIMIT 10",
            "Tool calls" to "SELECT id, tool, ok, durationMs, substr(argsJson,1,80) AS args, substr(outputJson,1,120) AS output FROM lab.tool_calls ORDER BY id DESC LIMIT 20",
            "Proposals" to "SELECT proposalId, sessionId, chainId, status, stepsJson, datetime(createdAtMs/1000,'unixepoch') AS created FROM tool_proposals ORDER BY createdAtMs DESC",
            "Simulations" to "SELECT simulationId, proposalId, status, failedStep, reasonCode, ticketId, ticketStatus, datetime(createdAtMs/1000,'unixepoch') AS created FROM tool_simulations ORDER BY createdAtMs DESC",
            "Execution steps" to "SELECT ticketId, stepIndex, status, policyStatus, txHash, errorCode FROM tool_execution_steps ORDER BY updatedAtMs DESC",
        )
    }

    override fun close() {
        runCatching { firewall.close() }
        runtime.close()
        labDb.close()
    }
}

fun formatTable(result: QueryResult): String {
    if (result.columns.isEmpty()) return result.message
    val widths = result.columns.indices.map { col ->
        (listOf(result.columns[col]) + result.rows.map { it[col] }).maxOf { it.length.coerceAtMost(60) }
    }
    fun line(cells: List<String>) = cells.mapIndexed { i, c -> c.take(60).padEnd(widths[i]) }.joinToString(" | ")
    return buildString {
        appendLine(line(result.columns))
        appendLine(widths.joinToString("-+-") { "-".repeat(it) })
        result.rows.forEach { appendLine(line(it)) }
        append(result.message)
    }
}

private fun render(output: ToolOutput): String = when (output) {
    is ToolOutput.Json -> PRETTY.encodeToString(JsonElement.serializer(), output.value)
    is ToolOutput.Text -> output.value
}

private fun newSessionId() = "chat-${UUID.randomUUID()}"

val PRETTY = Json { prettyPrint = true; encodeDefaults = true }
private val PRETTY_COMPACT = Json { encodeDefaults = true }
