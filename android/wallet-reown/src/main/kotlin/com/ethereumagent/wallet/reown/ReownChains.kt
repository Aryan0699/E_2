package com.ethereumagent.wallet.reown

import com.reown.appkit.client.Modal

object ReownChains {
    private val ether = Modal.Model.Token(name = "Ether", symbol = "ETH", decimal = 18)
    private val methods = listOf("eth_sendTransaction")
    private val optionalMethods = listOf("wallet_switchEthereumChain", "wallet_addEthereumChain")
    private val events = listOf("accountsChanged", "chainChanged")

    val supported: List<Modal.Model.Chain> = listOf(
        Modal.Model.Chain(
            chainName = "Ethereum",
            chainNamespace = "eip155",
            chainReference = "1",
            requiredMethods = methods,
            optionalMethods = optionalMethods,
            events = events,
            token = ether,
            rpcUrl = "https://gateway.tenderly.co/public/mainnet",
            blockExplorerUrl = "https://etherscan.io",
        ),
        Modal.Model.Chain(
            chainName = "Sepolia",
            chainNamespace = "eip155",
            chainReference = "11155111",
            requiredMethods = methods,
            optionalMethods = optionalMethods,
            events = events,
            token = ether,
            rpcUrl = "https://gateway.tenderly.co/public/sepolia",
            blockExplorerUrl = "https://sepolia.etherscan.io",
        ),
    )
}
