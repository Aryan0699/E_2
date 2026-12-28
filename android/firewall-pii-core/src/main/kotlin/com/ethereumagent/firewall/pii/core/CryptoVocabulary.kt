package com.ethereumagent.firewall.pii.core

/**
 * Words that are never personal data in a wallet conversation: networks, tokens, units and wallet
 * products. The PII model sometimes labels them as names (e.g. "Sepolia" as a PERSON, or even a
 * sub-word like "sep"), which would hide the user's intent from the agent.
 */
object CryptoVocabulary {
    private val TERMS = listOf(
        // networks
        "ethereum", "eth", "ether", "mainnet", "testnet", "sepolia", "holesky", "hoodi", "goerli", "ropsten", "rinkeby", "kovan",
        "arbitrum", "optimism", "base", "polygon", "matic", "zkevm", "zksync", "linea", "scroll", "blast", "mantle", "gnosis",
        "xdai", "avalanche", "avax", "bsc", "bnb", "binance", "fantom", "celo", "starknet", "solana", "sol", "bitcoin", "btc",
        // tokens
        "usdc", "usdt", "dai", "weth", "wbtc", "steth", "wsteth", "reth", "link", "uni", "pepe", "shib",
        // units and protocol words
        "wei", "gwei", "gas", "erc20", "erc-20", "erc721", "nft", "ens", "evm", "l1", "l2",
        // wallets and infrastructure
        "metamask", "rainbow", "walletconnect", "reown", "ledger", "trezor", "coinbase", "etherscan", "uniswap", "infura", "alchemy",
    )

    private val WORD = Regex(
        "(?i)^(?:${TERMS.joinToString("|") { Regex.escape(it) }})(?:[-_ ]?(?:network|chain|testnet|mainnet|net|scan))?$",
    )

    fun isCryptoTerm(word: String): Boolean = WORD.matches(word.trim())

    /**
     * True when the span [start, end) covers only crypto terms, after widening it to whole words
     * (so a sub-word span such as "sep" inside "sepolia" is judged as "sepolia").
     */
    fun coversOnlyCryptoTerms(text: String, start: Int, end: Int): Boolean {
        var from = start
        var to = end
        while (from > 0 && text[from - 1].isLetterOrDigit()) from--
        while (to < text.length && text[to].isLetterOrDigit()) to++
        val words = text.substring(from, to).split(Regex("[^\\p{L}\\p{N}-]+")).filter { it.isNotBlank() }
        return words.isNotEmpty() && words.all(::isCryptoTerm)
    }
}
