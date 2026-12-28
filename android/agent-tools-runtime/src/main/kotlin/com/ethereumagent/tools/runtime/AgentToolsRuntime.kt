package com.ethereumagent.tools.runtime

import android.content.Context
import android.util.Log
import androidx.sqlite.db.SupportSQLiteOpenHelper
import com.ethereumagent.tools.contract.AgentToolRegistry
import com.ethereumagent.tools.core.*
import com.ethereumagent.tools.network.*
import com.ethereumagent.tools.storage.DatabaseEncryption
import com.ethereumagent.tools.storage.RoomToolStore
import com.ethereumagent.tools.storage.EncryptedPolicyStore
import com.ethereumagent.tools.storage.ToolDatabase
import java.io.Closeable
import okhttp3.OkHttpClient

class AgentToolsRuntime private constructor(
    val registry: AgentToolRegistry,
    val store: RoomToolStore,
    /** The shared `agent-tools.db`; the agent keeps its memory tables in the same file. */
    val database: ToolDatabase,
    /** Settles transfers whose outcome is unknown (no wallet answer, or the app died mid-request) from the chain. */
    val reconciler: ExecutionReconciler,
    val policySettings: EncryptedPolicyStore,
    val swaps: SwapRuntime,
    val deployments: DeploymentRuntime,
) : Closeable {
    override fun close() = database.close()

    companion object {
        fun create(
            context: Context,
            networkConfig: ToolNetworkConfigProvider,
            httpClient: OkHttpClient = OkHttpClient(),
            databaseName: String = "agent-tools.db",
            /** SQLCipher by default (key wrapped by the Android Keystore); null means a plaintext file, for tests only. */
            openHelperFactory: SupportSQLiteOpenHelper.Factory? = DatabaseEncryption.openHelperFactory(context, databaseName),
            resolutionProviders: List<ResolutionProvider> = emptyList(),
            connectedAccount: ConnectedAccountPort? = null,
            simulation: SimulationPort? = null,
            execution: TransactionExecutionPort? = null,
            walletState: WalletStatePort? = null,
            enforcePolicy: Boolean = false,
            ticketTtlMs: Long = 10 * 60_000,
        ): AgentToolsRuntime {
            require(ticketTtlMs > 0)
            val database = ToolDatabase.open(context, databaseName, openHelperFactory)
            val store = RoomToolStore(database)
            val policy = EncryptedPolicyStore(database, databaseName)
            val rpc = JsonRpcClient(httpClient, networkConfig)
            val providers = resolutionProviders + LiteralResolutionProvider()
            val ports = ToolPorts(
                contractReferences = store,
                resolutions = store,
                calculators = store,
                resolutionProviders = providers,
                explorer = EtherscanExplorer(httpClient, networkConfig),
                exchangeRates = CoinGeckoExchangeRates(httpClient, networkConfig),
                chainReads = rpc,
                ens = EnsResolver(rpc),
                connectedAccount = connectedAccount,
                transactions = store,
                simulation = simulation,
                execution = execution,
                walletState = walletState,
                ticketTtlMs = ticketTtlMs,
                policy = policy.takeIf { enforcePolicy },
                policyLog = PolicyLog { stage, step, code ->
                    Log.i("TRANSFER_POLICY", "stage=$stage step=${step ?: "-"} code=$code")
                },
            )
            return AgentToolsRuntime(AgentTools.create(ports), store, database, ExecutionReconciler(ports), policy, SwapRuntime(ports), DeploymentRuntime(ports))
        }
    }
}
