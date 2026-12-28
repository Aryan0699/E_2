package com.ethereumagent.wallet.testclient

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.ModalBottomSheetValue
import androidx.compose.material.rememberModalBottomSheetState
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.ethereumagent.wallet.contract.TransactionRequest
import com.ethereumagent.wallet.contract.TransactionRequests
import com.ethereumagent.wallet.contract.WalletAccount
import com.ethereumagent.wallet.contract.WalletErrorCode
import com.ethereumagent.wallet.contract.WalletException
import com.ethereumagent.wallet.contract.WalletState
import com.ethereumagent.wallet.contract.WalletSubmission
import com.ethereumagent.wallet.reown.ReownWalletClient
import com.google.accompanist.navigation.material.BottomSheetNavigator
import com.google.accompanist.navigation.material.ExperimentalMaterialNavigationApi
import com.google.accompanist.navigation.material.ModalBottomSheetLayout
import com.reown.appkit.ui.appKitGraph
import com.reown.appkit.ui.AppKitTheme
import com.reown.appkit.ui.openAppKit
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val walletApplication get() = application as WalletTestApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        walletApplication.handleOrQueueDeepLink(intent?.dataString)
        setContent {
            MaterialTheme {
                Surface(Modifier.fillMaxSize()) {
                    val runtime by walletApplication.runtime.collectAsState()
                    RuntimeContent(runtime, walletApplication)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        walletApplication.handleOrQueueDeepLink(intent.dataString)
    }

    override fun onResume() {
        super.onResume()
        (walletApplication.runtime.value as? WalletRuntime.Ready)?.connector?.refreshAccount()
    }
}

@Composable
private fun RuntimeContent(runtime: WalletRuntime, application: WalletTestApplication) {
    when (runtime) {
        WalletRuntime.ConfigurationMissing -> SetupMessage()
        WalletRuntime.Initializing -> CenteredMessage("Initializing Reown AppKit…", loading = true)
        is WalletRuntime.Failed -> CenteredMessage(runtime.message)
        is WalletRuntime.Ready -> {
            LaunchedEffect(runtime.connector) { application.dispatchPendingDeepLink() }
            WalletApp(runtime.connector)
        }
    }
}

@Composable
private fun SetupMessage() {
    Column(
        Modifier.fillMaxSize().padding(24.dp).testTag("configuration-missing"),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("Reown project ID required", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(12.dp))
        Text("Add REOWN_PROJECT_ID=<your project id> to android/local.properties, then rebuild the APK.")
        Spacer(Modifier.height(8.dp))
        Text("The value is used only to initialize AppKit and is never displayed or logged.")
    }
}

@Composable
private fun CenteredMessage(message: String, loading: Boolean = false) {
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        if (loading) CircularProgressIndicator()
        Text(message, Modifier.padding(top = 12.dp))
    }
}

@OptIn(ExperimentalMaterialNavigationApi::class)
@Composable
private fun WalletApp(connector: ReownWalletClient) {
    val sheetState = rememberModalBottomSheetState(ModalBottomSheetValue.Hidden, skipHalfExpanded = true)
    val bottomSheetNavigator = remember { BottomSheetNavigator(sheetState) }
    val navController = rememberNavController(bottomSheetNavigator)
    LaunchedEffect(navController, connector) {
        navController.currentBackStackEntryFlow.collect { entry ->
            if (entry.destination.route == "wallet") connector.refreshAccount()
        }
    }

    AppKitTheme {
        ModalBottomSheetLayout(
            bottomSheetNavigator = bottomSheetNavigator,
            sheetShape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            NavHost(navController = navController, startDestination = "wallet") {
                composable("wallet") {
                    WalletScreen(
                        connector = connector,
                        openConnection = { navController.openAppKit(onError = {}) },
                        openNetwork = { navController.openAppKit(shouldOpenChooseNetwork = true, onError = {}) },
                    )
                }
                appKitGraph(navController)
            }
        }
    }
}

@Composable
private fun WalletScreen(
    connector: ReownWalletClient,
    openConnection: () -> Unit,
    openNetwork: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val walletState by connector.state.collectAsState()
    val account = walletState.accountOrNull()
    var transactionJson by remember { mutableStateOf(sepoliaExample(ZERO_ADDRESS)) }
    var draftCustomized by remember { mutableStateOf(false) }
    var mainnetConfirmed by remember { mutableStateOf(false) }
    var submission by remember { mutableStateOf<WalletSubmission?>(null) }
    var localError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(account?.address, account?.chainId) {
        mainnetConfirmed = false
        submission = null
        if (!draftCustomized && account != null) transactionJson = sepoliaExample(account.address)
    }

    val parsed = remember(transactionJson) { runCatching { TransactionRequests.parse(transactionJson) } }
    val request = parsed.getOrNull()
    val preview = request?.let { runCatching { TransactionRequests.toEthereumParams(it) }.getOrNull() }
    val isPending = walletState is WalletState.AwaitingWallet
    val mainnetNeedsConfirmation = request?.chainId == TransactionRequests.MAINNET_CHAIN_ID && !mainnetConfirmed

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Reown Wallet Payment Lab", style = MaterialTheme.typography.headlineSmall)
        Text(
            "The wallet performs the final approval, signing, and broadcast. This app cannot sign on your behalf.",
            color = MaterialTheme.colorScheme.primary,
        )

        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Wallet connection", style = MaterialTheme.typography.titleMedium)
                Text(statusText(walletState))
                account?.let {
                    Text("Address: ${shortAddress(it.address)}", fontFamily = FontFamily.Monospace)
                    Text("Network: ${chainName(it.chainId)} (${it.chainId})")
                    TextButton(onClick = { copy(context, "wallet address", it.address) }) { Text("Copy address") }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = openConnection, enabled = !isPending) {
                        Text(if (account == null) "Connect Wallet" else "Wallet Details")
                    }
                    Button(onClick = openNetwork, enabled = account != null && !isPending) { Text("Change Network") }
                    TextButton(
                        onClick = {
                            scope.launch {
                                runCatching { connector.disconnect() }
                                    .onFailure { localError = safeError(it) }
                            }
                        },
                        enabled = account != null && !isPending,
                    ) { Text("Disconnect") }
                }
            }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = {
                transactionJson = sepoliaExample(account?.address ?: ZERO_ADDRESS)
                draftCustomized = false
                mainnetConfirmed = false
                submission = null
            }) { Text("Load Sepolia example") }
            if (account != null) {
                TextButton(onClick = {
                    transactionJson = replaceSender(transactionJson, account.address)
                    draftCustomized = true
                    mainnetConfirmed = false
                }) { Text("Use connected address") }
            }
        }

        OutlinedTextField(
            value = transactionJson,
            onValueChange = {
                transactionJson = it
                draftCustomized = true
                mainnetConfirmed = false
                submission = null
                localError = null
            },
            label = { Text("Desktop TransactionRequest JSON") },
            modifier = Modifier.fillMaxWidth().height(310.dp).testTag("transaction-json"),
            textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
        )

        if (preview != null) {
            Text("Exact eth_sendTransaction params", style = MaterialTheme.typography.titleMedium)
            Card(Modifier.fillMaxWidth().testTag("transaction-preview")) {
                Column(Modifier.padding(12.dp)) {
                    Text(preview, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                    TextButton(onClick = { copy(context, "transaction params", preview) }) { Text("Copy params") }
                }
            }
        } else {
            ErrorCard(parsed.exceptionOrNull()?.let(::safeError) ?: "INVALID_REQUEST: Transaction JSON is invalid")
        }

        if (request?.chainId == TransactionRequests.MAINNET_CHAIN_ID) {
            Card(Modifier.fillMaxWidth()) {
                Row(Modifier.padding(12.dp)) {
                    Checkbox(checked = mainnetConfirmed, onCheckedChange = { mainnetConfirmed = it })
                    Text("I understand that approving this request can send real ETH on Mainnet.", Modifier.padding(top = 12.dp))
                }
            }
        }

        Button(
            onClick = {
                val current = request ?: return@Button
                localError = null
                submission = null
                scope.launch {
                    try {
                        submission = connector.sendTransaction(current)
                    } catch (error: WalletException) {
                        localError = safeError(error)
                        if (error.code == WalletErrorCode.WRONG_CHAIN) openNetwork()
                    } catch (_: Throwable) {
                        localError = "INTERNAL_ERROR: Wallet operation failed"
                    }
                }
            },
            enabled = request != null && account != null && !isPending && !mainnetNeedsConfirmation,
            modifier = Modifier.fillMaxWidth().testTag("request-wallet-approval"),
        ) {
            if (isPending) CircularProgressIndicator(Modifier.height(22.dp))
            else Text("Request Wallet Approval")
        }

        localError?.let { ErrorCard(it) }
        val stateFailure = walletState as? WalletState.Failed
        if (stateFailure != null && localError == null) ErrorCard("${stateFailure.code}: ${stateFailure.message}")
        submission?.let {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("Wallet broadcast accepted", style = MaterialTheme.typography.titleMedium)
                    Text("Request ID: ${it.requestId ?: "not available"}")
                    Text(it.txHash, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                    TextButton(onClick = { copy(context, "transaction hash", it.txHash) }) { Text("Copy hash") }
                }
            }
        }
        Spacer(Modifier.height(28.dp))
    }
}

@Composable
private fun ErrorCard(message: String) {
    Card(Modifier.fillMaxWidth()) {
        Text(message, Modifier.padding(12.dp), color = MaterialTheme.colorScheme.error)
    }
}

private fun WalletState.accountOrNull(): WalletAccount? = when (this) {
    is WalletState.Connected -> account
    is WalletState.AwaitingWallet -> account
    is WalletState.Failed -> account
    else -> null
}

private fun statusText(state: WalletState): String = when (state) {
    WalletState.ConfigurationMissing -> "Configuration missing"
    WalletState.Initializing -> "Initializing"
    WalletState.Disconnected -> "Not connected"
    WalletState.Connecting -> "Connecting"
    is WalletState.Connected -> "Connected"
    is WalletState.AwaitingWallet -> "Waiting for approval in the wallet${state.requestId?.let { " (request $it)" } ?: ""}"
    is WalletState.Failed -> "Last operation failed; the connection can be retried"
}

private fun safeError(error: Throwable): String = when (error) {
    is WalletException -> "${error.code}: ${error.message}"
    else -> "INVALID_REQUEST: Transaction JSON is invalid or contains unsupported fields"
}

private fun chainName(chainId: Long): String = when (chainId) {
    1L -> "Ethereum Mainnet"
    11_155_111L -> "Sepolia"
    else -> "Unsupported network"
}

private fun shortAddress(value: String): String =
    if (value.length > 12) "${value.take(8)}…${value.takeLast(6)}" else value

private fun copy(context: Context, label: String, value: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    clipboard.setPrimaryClip(ClipData.newPlainText(label, value))
}

private fun replaceSender(source: String, address: String): String = runCatching {
    val request = TransactionRequests.parse(source)
    transactionJson(request.copy(from = address))
}.getOrElse { sepoliaExample(address) }

private fun sepoliaExample(address: String): String = transactionJson(
    TransactionRequest(
        stepIndex = 1,
        chainId = 11_155_111L,
        from = address,
        to = "0x000000000000000000000000000000000000dEaD",
        value = "1",
        data = "0x",
    ),
)

private fun transactionJson(request: TransactionRequest): String = """{
  "stepIndex": ${request.stepIndex},
  "chainId": ${request.chainId},
  "from": "${request.from}",
  "to": "${request.to}",
  "value": "${request.value}",
  "data": "${request.data}"
}"""

private const val ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
