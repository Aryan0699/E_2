package com.ethereumagent.agent.runtime

import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.NativeTransferSessionSimulator
import com.ethereumagent.simulator.revm.AndroidSimulatorLoggerBridge
import com.ethereumagent.simulator.revm.RevmNativeEngine
import com.ethereumagent.simulator.rpc.RpcChainStateProvider
import com.ethereumagent.tools.core.SessionSimulationPort
import com.ethereumagent.tools.core.SimulationPort
import com.ethereumagent.tools.network.ToolNetworkConfigProvider

/**
 * The on-device simulator: REVM over a snapshot fetched from the chain's RPC. Every simulate call
 * opens its own session (fresh snapshot at `latest`), runs all steps in order on it, and closes it.
 */
fun revmSimulationPort(networkConfig: ToolNetworkConfigProvider): SimulationPort {
    AndroidSimulatorLoggerBridge.install()
    val simulator = NativeTransferSessionSimulator(RpcChainStateProvider(), RevmNativeEngine())
    return SessionSimulationPort(simulator, config = { chainId ->
        networkConfig.current().rpcUrls[chainId]?.takeIf { it.isNotBlank() }?.let { SimulatorConfig(it, chainId) }
    })
}
