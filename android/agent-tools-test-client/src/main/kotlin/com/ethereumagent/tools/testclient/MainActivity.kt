package com.ethereumagent.tools.testclient

import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.i(TAG, "[UI-01] Agent tools test client starting")
        setContent {
            MaterialTheme {
                Surface(Modifier.fillMaxSize()) { LabScreen() }
            }
        }
    }
}

private val TABS = listOf("Tools", "Firewall", "DB")

@Composable
private fun LabScreen() {
    val appContext = LocalContext.current.applicationContext
    val lab = remember { LabController(appContext) }
    DisposableEffect(Unit) { onDispose { lab.close() } }
    val scope = rememberCoroutineScope()
    var tab by remember { mutableIntStateOf(0) }

    /** Runs a suspending action with the shared busy indicator. */
    fun run(action: suspend () -> Unit) {
        if (lab.busy) return
        scope.launch { lab.busy = true; try { action() } finally { lab.busy = false } }
    }

    Column(Modifier.fillMaxSize()) {
        TabRow(selectedTabIndex = tab) {
            TABS.forEachIndexed { index, title ->
                Tab(selected = tab == index, onClick = { tab = index }, text = { Text(title) })
            }
        }
        Column(
            Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                "Session ${lab.chatSessionId.take(13)}…" + if (lab.busy) "  • working…" else "",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
            )
            when (tab) {
                0 -> ToolsTab(lab, ::run)
                1 -> FirewallTab(lab, ::run) { statement -> lab.sql = statement; tab = 2; run { lab.runQuery(statement) } }
                else -> DbTab(lab, ::run)
            }
        }
    }
}

// ---------------------------------------------------------------- Tools tab

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ToolsTab(lab: LabController, run: (suspend () -> Unit) -> Unit) {
    val s = lab.settings
    var showConfig by remember { mutableStateOf(false) }
    var showSchema by remember { mutableStateOf(false) }
    var sepoliaRpc by remember { mutableStateOf(s.sepoliaRpc) }
    var mainnetRpc by remember { mutableStateOf(s.mainnetRpc) }
    var etherscanKey by remember { mutableStateOf(s.etherscanKey) }
    var coinGeckoKey by remember { mutableStateOf(s.coinGeckoKey) }
    var walletAddress by remember { mutableStateOf(s.walletAddress) }
    var selected by remember { mutableStateOf(lab.descriptors.first().name) }
    var argsText by remember { mutableStateOf(exampleArgs(selected)) }
    var last by remember { mutableStateOf<CallRecord?>(null) }

    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Config", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = { showConfig = !showConfig }) { Text(if (showConfig) "Hide" else "Edit") }
            }
            Text(
                "Etherscan key ${if (etherscanKey.isBlank()) "not set" else "set"} • CoinGecko key ${if (coinGeckoKey.isBlank()) "not set" else "set"}",
                style = MaterialTheme.typography.bodySmall,
            )
            if (showConfig) {
                ConfigField("Sepolia RPC URL (11155111)", sepoliaRpc) { sepoliaRpc = it; s.sepoliaRpc = it }
                ConfigField("Mainnet RPC URL (1) — used for ENS", mainnetRpc) { mainnetRpc = it; s.mainnetRpc = it }
                ConfigField("Etherscan API key (get_abi / get_sol_code)", etherscanKey) { etherscanKey = it; s.etherscanKey = it }
                ConfigField("CoinGecko demo API key (fiat_fetch)", coinGeckoKey) { coinGeckoKey = it; s.coinGeckoKey = it }
                ConfigField("Connected wallet address (tool context)", walletAddress) { walletAddress = it; s.walletAddress = it }
                TextButton(onClick = lab::newSession) { Text("New chat session (clears session-scoped references)") }
            }
        }
    }

    Text("Tool", style = MaterialTheme.typography.titleMedium)
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        lab.descriptors.forEach { d ->
            FilterChip(
                selected = d.name == selected,
                onClick = { selected = d.name; argsText = exampleArgs(d.name); last = null },
                label = { Text(d.name) },
            )
        }
    }
    val descriptor = lab.descriptors.first { it.name == selected }
    Text(descriptor.description, style = MaterialTheme.typography.bodyMedium)
    TextButton(onClick = { showSchema = !showSchema }) { Text(if (showSchema) "Hide input schema" else "Show input schema") }
    if (showSchema) MonoBlock(PRETTY.encodeToString(JsonObject.serializer(), descriptor.inputSchema))

    OutlinedTextField(
        value = argsText,
        onValueChange = { argsText = it },
        label = { Text("Arguments (JSON object)") },
        modifier = Modifier.fillMaxWidth().heightIn(min = 160.dp, max = 320.dp),
        textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Button(onClick = {
            val args = runCatching { PRETTY.parseToJsonElement(argsText) as JsonObject }.getOrNull()
            if (args == null) last = CallRecord(selected, false, 0, "Arguments must be a JSON object.", null)
            else run { last = lab.invoke(selected, args) }
        }, enabled = !lab.busy) { Text("Invoke $selected") }
        TextButton(onClick = { argsText = exampleArgs(selected) }) { Text("Reset example") }
        if (lab.busy) CircularProgressIndicator(Modifier.height(28.dp))
    }
    last?.let { ResultCard(it) }

    if (lab.history.isNotEmpty()) {
        HorizontalDivider()
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("History (${lab.history.size}) — also in lab.tool_calls", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            TextButton(onClick = { lab.history.clear() }) { Text("Clear") }
        }
        lab.history.forEach { r ->
            Text(
                "${if (r.ok) "✓" else "✗"} ${r.tool} — ${r.durationMs} ms",
                color = if (r.ok) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
    }
}

// ---------------------------------------------------------------- Firewall tab

@Composable
private fun FirewallTab(lab: LabController, run: (suspend () -> Unit) -> Unit, verifyInDb: (String) -> Unit) {
    Text("Input firewall → tools → DB", style = MaterialTheme.typography.titleMedium)
    Text(
        "1) Redact the text in the firewall daemon. 2) Resolve each placeholder with the resolve tool " +
            "(values come from the daemon's vault and are stored in tool_resolutions). 3) Calculate with the " +
            "references (stored in tool_calculations). 4) Verify in the DB.",
        style = MaterialTheme.typography.bodySmall,
    )
    OutlinedTextField(
        value = lab.firewallInput,
        onValueChange = { lab.firewallInput = it },
        label = { Text("User message") },
        modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Button(onClick = { run { lab.runFirewall() } }, enabled = !lab.busy) { Text("1. Run firewall") }
        if (lab.busy) CircularProgressIndicator(Modifier.height(28.dp))
    }
    Text("The first run downloads the PII model (~28 MB) inside the daemon.", style = MaterialTheme.typography.bodySmall)

    lab.firewallError?.let { ErrorText(it) }
    lab.firewallResponse?.let { response ->
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Sanitized text (what the agent sees) • ${response.durationMs} ms • model ${response.modelStatus}", style = MaterialTheme.typography.titleSmall)
                MonoBlock(response.processedText ?: "—")
                response.warnings.takeIf { it.isNotEmpty() }?.let { Text("Warnings: ${it.joinToString()}", style = MaterialTheme.typography.bodySmall) }
            }
        }
    }
    if (lab.entityRows.isNotEmpty()) {
        Text("Entities", style = MaterialTheme.typography.titleMedium)
        lab.entityRows.forEach { row ->
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(10.dp)) {
                    Text("${row.entity.placeholder}  [${row.entity.category} / ${row.entity.source}]", fontFamily = FontFamily.Monospace, fontSize = 12.sp)
                    Text("tag: ${row.tag ?: "—"} • ${row.status}", style = MaterialTheme.typography.bodySmall)
                    row.resolvedPlaceholder?.let { Text("→ $it", fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = MaterialTheme.colorScheme.primary) }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { run { lab.resolveAllEntities() } }, enabled = !lab.busy) { Text("2. Resolve all") }
            Button(onClick = { run { lab.calculateOnResolvedNumbers() } }, enabled = !lab.busy) { Text("3. Sum numbers") }
        }
        lab.calcResult?.let { ResultCard(it) }
        Button(onClick = { verifyInDb(lab.presetQueries().first { it.first == "Calc ⇐ firewall check" }.second) }, enabled = !lab.busy) {
            Text("4. Verify in DB")
        }
    }
}

// ---------------------------------------------------------------- DB tab

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DbTab(lab: LabController, run: (suspend () -> Unit) -> Unit) {
    Text("SQL console", style = MaterialTheme.typography.titleMedium)
    Text(
        "main = agent-tools.db (Room: tool_resolutions, tool_calculations, tool_proposals, tool_simulations, tool_execution_steps, …). " +
            "lab = agent-tools-lab.db (lab.tool_calls, lab.firewall_runs). SELECT/PRAGMA/WITH return rows; other statements are executed.",
        style = MaterialTheme.typography.bodySmall,
    )
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        lab.presetQueries().forEach { (label, statement) ->
            FilterChip(selected = lab.sql == statement, onClick = { lab.sql = statement }, label = { Text(label) })
        }
    }
    OutlinedTextField(
        value = lab.sql,
        onValueChange = { lab.sql = it },
        label = { Text("SQL") },
        modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 260.dp),
        textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Button(onClick = { run { lab.runQuery() } }, enabled = !lab.busy) { Text("Run query") }
        if (lab.busy) CircularProgressIndicator(Modifier.height(28.dp))
    }
    lab.queryError?.let { ErrorText(it) }
    lab.queryResult?.let { result ->
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(12.dp)) { MonoBlock(formatTable(result)) }
        }
    }
}

// ---------------------------------------------------------------- shared widgets

@Composable
private fun ConfigField(label: String, value: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value, onValueChange = onChange, label = { Text(label) }, singleLine = true,
        modifier = Modifier.fillMaxWidth(), textStyle = MaterialTheme.typography.bodySmall,
    )
}

@Composable
private fun ResultCard(record: CallRecord) {
    val colors = if (record.ok) CardDefaults.cardColors() else CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
    Card(Modifier.fillMaxWidth(), colors = colors) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("${record.tool}: ${if (record.ok) "SUCCESS" else "FAILURE"} • ${record.durationMs} ms", style = MaterialTheme.typography.titleSmall)
            MonoBlock(record.output)
        }
    }
}

@Composable
private fun ErrorText(message: String) {
    Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
        Text(message, Modifier.padding(12.dp), color = MaterialTheme.colorScheme.onErrorContainer)
    }
}

@Composable
private fun MonoBlock(text: String) {
    SelectionContainer {
        Text(
            text, fontFamily = FontFamily.Monospace, fontSize = 11.sp, lineHeight = 14.sp,
            modifier = Modifier.horizontalScroll(rememberScrollState()),
        )
    }
}

// ---------------------------------------------------------------- examples

private const val DEAD = "0x000000000000000000000000000000000000dEaD"
private const val SEPOLIA_WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14"
private const val MAINNET_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"

/** A working example argument set for each tool. */
private fun exampleArgs(tool: String): String = when (tool) {
    "build_txn" -> """{
  "to": "$DEAD",
  "value": "0.001",
  "chain_id": $SEPOLIA
}"""
    "build_smart_txn" -> """{
  "to": "$SEPOLIA_WETH",
  "value": null,
  "function_name": "transfer",
  "input_types": ["address", "uint256"],
  "output_types": ["bool"],
  "parameters": ["$DEAD", "1000000000000000"]
}"""
    "get_sol_code" -> """{
  "contract_address": "$MAINNET_USDC",
  "function_name": "transfer",
  "chain_id": 1
}"""
    "resolve" -> """{
  "placeholder": "vitalik.eth",
  "tag": "ethereum_name"
}"""
    "fiat_fetch" -> """{
  "base_asset": "ethereum",
  "target_asset": "usd"
}"""
    "reference_calculator" -> """{
  "expression": "<ResolvedXXXXXXXX> * <ResolvedYYYYYYYY>"
}"""
    "get_abi" -> """{
  "contract_address": "$MAINNET_USDC",
  "tag": 0,
  "chain_id": 1
}"""
    "read_chain" -> """{
  "operation": "account_read",
  "chain_id": $SEPOLIA,
  "address": "$DEAD",
  "include": ["balance", "nonce", "code_classification"]
}"""
    "execute_txn", "execution_status" -> """{
  "ticketId": "paste-ticketId-from-simulate_txn"
}"""
    else -> "{}"
}
