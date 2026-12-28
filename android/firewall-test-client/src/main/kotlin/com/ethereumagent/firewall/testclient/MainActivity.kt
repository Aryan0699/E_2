package com.ethereumagent.firewall.testclient

import android.app.Application
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.ipc.BinderFirewallClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface(modifier = Modifier.fillMaxSize()) { FirewallScreen() }
            }
        }
    }
}

data class ScreenState(
    val input: String = "Send 1.25 eth to 0xde709f2102306220921060314715629080e2fb77",
    val sessionId: String = "demo-session",
    val loading: Boolean = false,
    val response: FirewallResponse? = null,
    val connectionError: String? = null,
)

class MainViewModel(application: Application) : AndroidViewModel(application) {
    private val client = BinderFirewallClient(application)
    private val mutableState = MutableStateFlow(ScreenState())
    val state = mutableState.asStateFlow()

    fun setInput(value: String) = mutableState.update { it.copy(input = value) }
    fun setSession(value: String) = mutableState.update { it.copy(sessionId = value) }

    fun process() {
        val snapshot = state.value
        if (snapshot.loading) return
        mutableState.update { it.copy(loading = true, connectionError = null, response = null) }
        viewModelScope.launch {
            runCatching {
                client.process(FirewallRequest(UUID.randomUUID().toString(), snapshot.sessionId, snapshot.input))
            }.onSuccess { response ->
                mutableState.update { it.copy(loading = false, response = response) }
            }.onFailure { error ->
                mutableState.update {
                    it.copy(loading = false, connectionError = error.message ?: "Could not contact daemon")
                }
            }
        }
    }

    override fun onCleared() {
        client.close()
        super.onCleared()
    }
}

@Composable
private fun FirewallScreen(viewModel: MainViewModel = viewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("PII firewall test client", style = MaterialTheme.typography.headlineSmall)
        Text(
            "This APK talks to the separately installed local daemon over Binder.",
            style = MaterialTheme.typography.bodyMedium,
        )
        OutlinedTextField(
            value = state.sessionId,
            onValueChange = viewModel::setSession,
            label = { Text("Session ID") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = state.input,
            onValueChange = viewModel::setInput,
            label = { Text("Input text") },
            minLines = 5,
            modifier = Modifier.fillMaxWidth(),
        )
        Button(
            onClick = viewModel::process,
            enabled = !state.loading && state.input.isNotBlank() && state.sessionId.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (state.loading) {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(modifier = Modifier.size(20.dp))
                    Text("Processing (first run downloads model)…")
                }
            } else Text("Process")
        }
        state.connectionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        state.response?.let { ResultCard(it) }
    }
}

@Composable
private fun ResultCard(response: FirewallResponse) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            response.error?.let {
                Text("${it.code}: ${it.message}", color = MaterialTheme.colorScheme.error)
            } ?: Text(response.processedText.orEmpty(), style = MaterialTheme.typography.titleMedium)
            Text("Model: ${response.modelStatus} · ${response.durationMs} ms")
            response.entities.forEach { entity ->
                Text("${entity.placeholder}  ←  ${entity.source}", style = MaterialTheme.typography.bodySmall)
            }
            response.warnings.forEach { warning ->
                Text("Warning: $warning", color = MaterialTheme.colorScheme.error)
            }
        }
    }
}
