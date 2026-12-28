package com.ethereumagent.eval.compat

import com.ethereumagent.eval.model.TestSetup
import com.ethereumagent.tools.core.TransferPolicy
import java.math.BigDecimal
import java.math.BigInteger
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Mainnet token with the storage slot of its balances mapping (copied from E_2/testing/src/engine/TestSetup.ts). */
data class TokenInfo(val symbol: String, val address: String, val decimals: Int, val balanceSlot: Int)

object Tokens {
    val MAINNET: Map<String, TokenInfo> = listOf(
        TokenInfo("USDC", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 6, 9),
        TokenInfo("USDT", "0xdac17f958d2ee523a2206206994597c13d831ec7", 6, 2),
        TokenInfo("DAI", "0x6b175474e89094c44da98b954eedeac495271d0f", 18, 2),
        TokenInfo("WETH", "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", 18, 3),
        TokenInfo("WBTC", "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", 8, 0),
        TokenInfo("LINK", "0x514910771af9ca656af840dff83e8264ecf986ca", 18, 1),
        TokenInfo("UNI", "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", 18, 4),
    ).associateBy { it.symbol }

    fun bySymbolOrAddress(token: String): TokenInfo? =
        MAINNET[token.uppercase()] ?: MAINNET.values.firstOrNull { it.address.equals(token, ignoreCase = true) }

    /** keccak256(abi.encode(holder, slot)): the storage key of balances[holder] for a mapping at [slot]. */
    fun balanceStorageKey(holder: String, slot: Int): String {
        val word = ByteArray(64)
        val address = hex(holder.removePrefix("0x").lowercase())
        System.arraycopy(address, 0, word, 32 - address.size, address.size)
        val slotBytes = BigInteger.valueOf(slot.toLong()).toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
        System.arraycopy(slotBytes, 0, word, 64 - slotBytes.size, slotBytes.size)
        val digest = org.bouncycastle.jcajce.provider.digest.Keccak.Digest256().digest(word)
        return "0x" + digest.joinToString("") { "%02x".format(it) }
    }

    private fun hex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
}

data class TokenOverride(val token: TokenInfo, val raw: BigInteger)

/** The case's setup as the phone applies it. */
data class PhoneSetup(
    val ethBalanceWei: BigInteger,
    val tokenBalances: List<TokenOverride>,
    val contacts: List<Pair<String, String>>,
    val policy: TransferPolicy,
    val priorTurns: List<String>,
    val priorTurnStatus: List<String?>,
    val notes: List<String>,
)

sealed interface SetupResult {
    data class Ready(val setup: PhoneSetup) : SetupResult
    /** The case cannot be reproduced on the phone; it is skipped (not-run), never failed. */
    data class Unsupported(val reason: String) : SetupResult
}

/**
 * Translates desktop setup into phone terms:
 *  - wallet: a fresh address per repetition whose ETH/token balances are overridden in the
 *    simulator's fork and in RPC reads (desktop: Anvil setBalance / setStorageAt);
 *  - policy: desktop core policy fields → the phone's [TransferPolicy];
 *  - blockedAddresses → blockedRecipients;
 *  - contacts and deployContracts are unsupported (no address book in the app; no deployments on a real-chain fork).
 */
object SetupTranslator {
    const val DEFAULT_ETH = "10000"

    fun translate(setup: TestSetup?, chainId: Long): SetupResult {
        val s = setup ?: TestSetup()
        val notes = mutableListOf<String>()
        if (s.contacts.isNotEmpty()) {
            return SetupResult.Unsupported("setup.contacts: the phone app has no address book (only firewall placeholders resolve), so a bare name can never resolve")
        }
        if (s.deployContracts != null && s.deployContracts !is JsonNull && !(s.deployContracts is JsonArray && s.deployContracts.isEmpty())) {
            return SetupResult.Unsupported("setup.deployContracts: the phone harness cannot deploy contracts (it forks the real chain)")
        }
        val eth = s.ethBalance ?: DEFAULT_ETH
        val ethWei = units(eth, 18) ?: return SetupResult.Unsupported("ethBalance \"$eth\" is not a decimal ETH amount")

        val tokens = s.tokenBalances.map { entry ->
            if (chainId != 1L) return SetupResult.Unsupported("tokenBalances need a mainnet fork (requires.chainId 1); this case runs on chain $chainId")
            val token = Tokens.MAINNET[entry.token.uppercase()] ?: return SetupResult.Unsupported("tokenBalances: unknown token ${entry.token}")
            val raw = units(entry.amount, token.decimals) ?: return SetupResult.Unsupported("tokenBalances: ${entry.amount} ${entry.token} is not exact in ${token.decimals} decimals")
            TokenOverride(token, raw)
        }

        var rules = TransferPolicy(allowContractCalls = true) // desktop default policy allows token and swap operations
        for ((key, value) in s.policy.orEmpty()) {
            rules = when (key) {
                "supportedOperations" -> {
                    val ops = (value as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                        ?: return SetupResult.Unsupported("policy.supportedOperations must be a list")
                    notes += "policy supportedOperations=$ops → allowContractCalls=${ops.any { it != "native_transfer" }}"
                    rules.copy(allowContractCalls = ops.any { it != "native_transfer" })
                }
                "maximumTransactionAmounts" -> rules.copy(transactionLimitWei = nativeLimit(key, value, chainId) { return SetupResult.Unsupported(it) }
                    .also { notes += "policy $key → transactionLimitWei=$it" })
                "dailySpendingLimits" -> rules.copy(dailyLimitWei = nativeLimit(key, value, chainId) { return SetupResult.Unsupported(it) }
                    .also { notes += "policy $key → dailyLimitWei=$it" })
                else -> return SetupResult.Unsupported("policy.$key has no phone equivalent")
            }
        }
        if (s.blockedAddresses.isNotEmpty()) {
            rules = rules.copy(blockedRecipients = rules.blockedRecipients + s.blockedAddresses.map { it.address.lowercase() })
        }
        val policy = try {
            TransferPolicy(rules.transactionLimitWei, rules.dailyLimitWei, rules.gasEstimateLimitWei, rules.blockedRecipients, rules.allowContractCalls)
        } catch (error: IllegalArgumentException) {
            return SetupResult.Unsupported("policy is not valid on the phone: ${error.message}")
        }
        return SetupResult.Ready(PhoneSetup(
            ethBalanceWei = ethWei,
            tokenBalances = tokens,
            contacts = s.contacts.map { it.name to it.address },
            policy = policy,
            priorTurns = s.priorTurns,
            priorTurnStatus = s.priorTurnStatus,
            notes = notes,
        ))
    }

    /** The native-asset limit for [chainId] from a desktop limit list, in wei; null when none applies to this chain. */
    private inline fun nativeLimit(key: String, value: JsonElement, chainId: Long, unsupported: (String) -> Nothing): String? {
        val entries = value as? JsonArray ?: unsupported("policy.$key must be a list")
        var limit: String? = null
        for (entry in entries) {
            val obj = entry as? JsonObject ?: unsupported("policy.$key entries must be objects")
            val chain = (obj["chainId"] as? JsonPrimitive)?.contentOrNull
            val applies = chain == null || chain == "{{chainId}}" || chain.toLongOrNull() == chainId
            if (!applies) continue
            val asset = (obj["asset"] as? JsonPrimitive)?.contentOrNull ?: "native"
            if (asset != "native") unsupported("policy.$key for asset $asset has no phone equivalent (native limits only)")
            limit = (obj["amount"] as? JsonPrimitive)?.contentOrNull ?: unsupported("policy.$key entry has no amount")
        }
        return limit
    }

    /** A decimal amount in base units, or null when it is not exact at [decimals]. */
    fun units(amount: String, decimals: Int): BigInteger? = try {
        BigDecimal(amount.trim()).movePointRight(decimals).toBigIntegerExact()
    } catch (_: ArithmeticException) { null } catch (_: NumberFormatException) { null }
}
