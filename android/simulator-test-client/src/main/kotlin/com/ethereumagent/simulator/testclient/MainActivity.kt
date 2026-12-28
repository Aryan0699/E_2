package com.ethereumagent.simulator.testclient

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.simulator.contract.SimulationSession
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.core.NativeTransferSessionSimulator
import com.ethereumagent.simulator.core.SessionStateView
import com.ethereumagent.simulator.core.SimulatorLogger
import com.ethereumagent.simulator.revm.AndroidSimulatorLoggerBridge
import com.ethereumagent.simulator.revm.RevmNativeEngine
import com.ethereumagent.simulator.rpc.RpcChainStateProvider
import kotlinx.coroutines.launch
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // ── Install Android logcat bridge for all SIM_* tags ──
        AndroidSimulatorLoggerBridge.install()
        SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-01", "MainActivity.onCreate — EVM simulator test client starting")
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface(Modifier.fillMaxSize()) { SimulatorScreen() }
            }
        }
    }
}

@Composable
private fun SimulatorScreen() {
    val scope = rememberCoroutineScope()
    val engine = remember { RevmNativeEngine() }
    val simulator = remember { NativeTransferSessionSimulator(RpcChainStateProvider(), engine) }
    var chainId by remember { mutableStateOf(1L) }
    var rpcUrl by remember { mutableStateOf("") }
    var intentJson by remember { mutableStateOf(MAINNET_EXAMPLE) }
    var session by remember { mutableStateOf<SimulationSession?>(null) }
    var report by remember { mutableStateOf<SimulationReport?>(null) }
    var nextStep by remember { mutableIntStateOf(1) }
    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var nativeVersion by remember { mutableStateOf("not loaded") }

    fun closeSession() {
        if (session != null) {
            SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-02", "Closing active session")
        }
        session?.close()
        session = null
        nextStep = 1
    }

    fun openSession() {
        scope.launch {
            busy = true
            errorText = null
            closeSession()
            report = null
            try {
                SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-03", "Open Session requested")
                val intent = STRICT_JSON.decodeFromString<ExecutionIntent>(intentJson)
                session = simulator.openSession(intent, SimulatorConfig(rpcUrl, chainId))
                nativeVersion = engine.version
                SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-04", "Session opened")
            } catch (error: Throwable) {
                errorText = safeError(error)
                SimulatorLogger.e(SimulatorLogger.TAG_UI, "DBG-UI-ERR1", "Open Session failed")
            } finally {
                busy = false
            }
        }
    }

    DisposableEffect(Unit) { onDispose { session?.close() } }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Android REVM Native Transfer Lab", style = MaterialTheme.typography.headlineSmall)
        Text(
            "Local simulation only — this app never signs or broadcasts a transaction.",
            color = MaterialTheme.colorScheme.primary,
        )

        Text("Network", style = MaterialTheme.typography.titleMedium)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            NetworkButton("Mainnet", chainId == 1L) {
                if (chainId != 1L) { closeSession(); chainId = 1L; intentJson = MAINNET_EXAMPLE }
            }
            NetworkButton("Sepolia", chainId == 11_155_111L) {
                if (chainId != 11_155_111L) { closeSession(); chainId = 11_155_111L; intentJson = SEPOLIA_EXAMPLE }
            }
        }
        OutlinedTextField(
            value = rpcUrl,
            onValueChange = { rpcUrl = it },
            label = { Text("RPC URL (memory only)") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
        )
        OutlinedTextField(
            value = intentJson,
            onValueChange = { intentJson = it },
            label = { Text("Complete execution intent JSON") },
            modifier = Modifier.fillMaxWidth().height(330.dp),
            textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
        )

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = ::openSession, enabled = !busy && rpcUrl.isNotBlank()) { Text("Open Session") }
            Button(
                onClick = {
                    val active = session ?: return@Button
                    scope.launch {
                        busy = true
                        errorText = null
                        try {
                            SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-05", "Run Next Step requested — stepIndex=$nextStep")
                            val newReport = active.runStep(nextStep)
                            report = newReport
                            SimulatorLogger.i(SimulatorLogger.TAG_UI, "DBG-UI-06", "Step $nextStep rendered")
                            nextStep++
                        } catch (error: Throwable) {
                            errorText = safeError(error)
                            SimulatorLogger.e(SimulatorLogger.TAG_UI, "DBG-UI-ERR2", "Run Step $nextStep failed")
                        } finally { busy = false }
                    }
                },
                enabled = !busy && session != null && nextStep <= (session?.stepCount ?: 0),
            ) { Text("Run Next Step") }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = { closeSession(); report = null }, enabled = session != null) { Text("Close Session") }
            TextButton(onClick = ::openSession, enabled = !busy && rpcUrl.isNotBlank()) { Text("Refresh Session") }
            if (busy) CircularProgressIndicator(Modifier.height(28.dp))
        }

        errorText?.let { ErrorCard(it) }
        session?.let { active ->
            val state = active as? SessionStateView
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("Pinned snapshot", style = MaterialTheme.typography.titleMedium)
                    Text("Block ${active.pinnedBlock.number}")
                    Text(active.pinnedBlock.hash, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                    Text("Spec ${active.pinnedBlock.spec} • native $nativeVersion")
                    Text("Next step $nextStep of ${active.stepCount}")
                    if (state != null) {
                        Text("Sender balance: ${state.senderBalanceBefore} → ${state.senderBalanceAfter}")
                        Text("Sender nonce: ${state.senderNonceBefore} → ${state.senderNonceAfter}")
                    }
                }
            }
        }
        report?.let { current ->
            Text("Cumulative step results", style = MaterialTheme.typography.titleMedium)
            current.steps.forEach { step ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp)) {
                        Text("Step ${step.index}: ${step.status}")
                        Text("Gas used ${step.gasUsed} • estimated cost ${step.estimatedGasCost}")
                        Text("Maximum gas cost ${step.maxGasCost}")
                        step.reasonCode?.let { Text("Failure: $it", color = MaterialTheme.colorScheme.error) }
                    }
                }
            }
            Text("Cumulative report JSON", style = MaterialTheme.typography.titleMedium)
            Text(
                PRETTY_JSON.encodeToString(current),
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Spacer(Modifier.height(32.dp))
    }
}

@Composable
private fun NetworkButton(label: String, selected: Boolean, onClick: () -> Unit) {
    if (selected) Button(onClick = onClick) { Text(label) }
    else TextButton(onClick = onClick) { Text(label) }
}

@Composable
private fun ErrorCard(message: String) {
    Card(Modifier.fillMaxWidth()) {
        Text(message, Modifier.padding(12.dp), color = MaterialTheme.colorScheme.error)
    }
}

private fun safeError(error: Throwable): String = when (error) {
    is SimulatorException -> "${error.code} (${error.stage}): ${error.message}"
    is kotlinx.serialization.SerializationException -> "INVALID_INTENT: Intent JSON is invalid or contains unknown fields"
    else -> "INTERNAL_ERROR: Simulator operation failed"
}

private val STRICT_JSON = Json { ignoreUnknownKeys = false }
private val PRETTY_JSON = Json { prettyPrint = true; encodeDefaults = true }

private const val MAINNET_EXAMPLE = """{
  "version": "1",
  "requestId": "android-revm-mainnet",
  "chainId": 1,
  "account": { "type": "eoa", "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" },
  "steps": [
    { "kind": "native_transfer", "to": "0x000000000000000000000000000000000000dEaD", "value": "1", "data": "0x" },
    { "kind": "native_transfer", "to": "0x000000000000000000000000000000000000dEaD", "value": "2", "data": "0x" }
  ]
}"""

private const val SEPOLIA_EXAMPLE = """{
  "version": "1",
  "requestId": "android-revm-sepolia",
  "chainId": 11155111,
  "account": { "type": "eoa", "address": "0x1000000000000000000000000000000000000000" },
  "steps": [
    { "kind": "native_transfer", "to": "0x2000000000000000000000000000000000000000", "value": "1", "data": "0x", "gas": "10000000" },
    { "kind": "native_transfer", "to": "0x3000000000000000000000000000000000000000", "value": "2", "data": "0x", "gas": "10000000" }
  ]
}"""
