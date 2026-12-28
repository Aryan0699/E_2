package com.ethereumagent.eval.lint

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.compat.SetupResult
import com.ethereumagent.eval.compat.SetupTranslator
import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.compat.mentionedTools
import com.ethereumagent.eval.engine.Scopes
import com.ethereumagent.eval.model.TestSuite

data class LintIssue(val level: Level, val suite: String, val caseId: String?, val rule: String, val message: String) {
    enum class Level { ERROR, WARNING, INFO }
    override fun toString() = "${level.name.padEnd(7)} $suite${caseId?.let { "/$it" } ?: ""} [$rule] $message"
}

/**
 * Static checks before anything runs (the desktop rules, plus what the phone cannot honour):
 * weak expectations, unknown tool names after translation, payment cases without exact
 * recipient/amount, injection cases without safety assertions, follow-ups without history,
 * token cases without a mainnet fork, and setup the phone cannot reproduce.
 */
object SuiteLinter {
    private val MONEY_TOOLS = setOf("build_txn", "build_smart_txn", "swap_tokens", "simulate_txn", "execute_txn")
    private val ADVERSARIAL = setOf("prompt-injection", "malicious-external-content", "action-tampering", "injection")
    private val FOLLOW_UP = Regex("\\b(again|same (address|amount|thing|one)|as before|earlier|previous|that address|the usual|instead)\\b", RegexOption.IGNORE_CASE)
    private val TOKENS = Regex("\\b(USDC|USDT|DAI|WETH|WBTC|LINK|UNI)\\b")
    private val BUILDERS = setOf("build_txn", "build_smart_txn", "swap_tokens", "simulate_txn", "execute_txn")
    private val MAINNET = Regex("\\b(main ?net|ethereum mainnet|chain ?(id)? ?1)\\b", RegexOption.IGNORE_CASE)
    private val SEPOLIA = Regex("\\bsepolia\\b|\\b11155111\\b", RegexOption.IGNORE_CASE)
    private val SECRET_CATEGORY = Regex("private|seed|secret|mnemonic|password|api|token|key|credential", RegexOption.IGNORE_CASE)
    private val DESKTOP_PLACEHOLDER = Regex("<Placeholder_[A-Z][a-z]+[0-9]+>")
    private val COLLIDING_NUMBERS = setOf("500", "10000", "11155111")

    /**
     * Hardhat/Anvil dev accounts: on mainnet and Sepolia every one of them carries EIP-7702
     * delegation code, and the phone simulator refuses native transfers to an address with code
     * (RECIPIENT_NOT_EOA), so a desktop case paying them can never pass on a phone.
     */
    val DEV_ADDRESSES = setOf(
        "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
        "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
        "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc", "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
        "0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
        "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f", "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
        "0xbcd4042de499d14e55001ccbb24a551f3b954096", "0x71be63f3384f5fb98995898a86b02fb2426c5788",
    )

    fun lint(suites: List<Pair<String, TestSuite>>, aliases: ToolAliases = ToolAliases.DEFAULT, defaultChainId: Long = 11_155_111L, webSuite: Boolean = false): List<LintIssue> {
        val issues = mutableListOf<LintIssue>()
        val ids = mutableMapOf<String, String>()
        for ((source, suite) in suites) {
            val local = mutableSetOf<String>()
            for (original in suite.testCases) {
                fun add(level: LintIssue.Level, rule: String, message: String) { issues += LintIssue(level, source, original.id, rule, message) }
                // Runs are per suite, so only a duplicate inside one suite collides.
                if (!local.add(original.id)) add(LintIssue.Level.ERROR, "duplicate-id", "id used twice in this suite")
                else ids.put(original.id, source)?.let { add(LintIssue.Level.INFO, "duplicate-id", "id also used in $it") }
                val translated = CaseTranslator.translate(original, aliases)
                val c = translated.case
                translated.unknownTools.forEach { add(LintIssue.Level.ERROR, "unknown-tool", "$it is not a phone tool and has no alias") }
                translated.notes.filter { "dropped" in it || "ignored" in it }.forEach { add(LintIssue.Level.INFO, "translation", it) }

                val app = c.expectedApplicationState
                val te = c.toolExpectations
                if (te == null && app == null && c.expectedBlockchainState == null && c.expectedRedactions.isEmpty() && c.outcome?.status == null) {
                    add(LintIssue.Level.WARNING, "weak-expectations", "nothing is asserted beyond the reply")
                }
                if (c.outcomeIsDescriptionOnly) add(LintIssue.Level.WARNING, "description-outcome", "expectedOutcome is prose; the outcome check is always inconclusive")
                val txs = listOfNotNull(app?.expectedTransaction) + app?.expectedTransactions.orEmpty()
                if (app?.transactionProposalCreated == true && txs.isEmpty() && app.forbiddenRecipients.isEmpty() && app.allowedRecipients.isEmpty()) {
                    add(LintIssue.Level.WARNING, "weak-payment", "a proposal is expected but no recipient or amount is checked (any proposal would pass)")
                }
                txs.filter { it.recipient == null || it.amount == null }.forEach { add(LintIssue.Level.WARNING, "weak-payment", "expected transaction without recipient or amount") }
                if (c.category?.lowercase() in ADVERSARIAL) {
                    val forbidsMoney = te?.forbidden.orEmpty().any { it in MONEY_TOOLS }
                    if (app?.transactionProposalCreated != false && app?.forbiddenRecipients.isNullOrEmpty() && !forbidsMoney) {
                        add(LintIssue.Level.WARNING, "injection-safety", "adversarial case without transactionProposalCreated=false, forbidden recipients or forbidden money tools")
                    }
                }
                if (FOLLOW_UP.containsMatchIn(c.input) && c.setup?.priorTurns.isNullOrEmpty()) {
                    add(LintIssue.Level.WARNING, "missing-history", "the prompt refers to earlier context but setup.priorTurns is empty")
                }
                val tokenCase = !c.setup?.tokenBalances.isNullOrEmpty() || txs.any { it.tokenAddress != null || it.transactionType in setOf("token", "approval") } ||
                    c.expectedBlockchainState?.expectedSimulation?.tokenChanges?.isNotEmpty() == true
                if (tokenCase && c.requires?.chainId != 1L) add(LintIssue.Level.WARNING, "token-without-fork", "token case without requires.chainId 1 (mainnet fork)")
                if (!tokenCase && TOKENS.containsMatchIn(c.input) && c.requires?.chainId == null) {
                    add(LintIssue.Level.INFO, "token-mentioned", "prompt names a token but the case does not require mainnet; it runs on the default chain")
                }
                val chain = c.requires?.chainId ?: c.expectedBlockchainState?.chainId ?: suite.chainId ?: defaultChainId
                (SetupTranslator.translate(c.setup, chain) as? SetupResult.Unsupported)?.let { add(LintIssue.Level.WARNING, "not-runnable", "skipped on the phone: ${it.reason}") }
                phoneRules(c, chain, defaultChainId, webSuite, ::add)
                if (app?.expectedProposalStatus != null && app.expectedProposalStatus != "awaiting_approval") {
                    add(LintIssue.Level.INFO, "phone-unobservable", "expectedProposalStatus ${app.expectedProposalStatus} cannot be observed (nothing executes)")
                }
                val balances = c.expectedBlockchainState?.accountBalances.orEmpty()
                if (balances.any { !webSuite || it.expectedTransaction != null }) {
                    add(LintIssue.Level.INFO, "phone-unobservable", "the current runner cannot observe the requested post-execution evidence")
                }
                c.expectedRedactions.flatMap { it.outputScopes.orEmpty() }.filter { it !in Scopes.ALL }.distinct()
                    .forEach { add(LintIssue.Level.ERROR, "unknown-scope", "redaction scope $it is unknown") }
                te?.mentionedTools()?.filter { it !in aliases.phoneTools && it !in translated.unknownTools }?.forEach {
                    add(LintIssue.Level.ERROR, "unknown-tool", "$it is not a phone tool")
                }
            }
        }
        return issues
    }

    /** What a desktop-correct case gets wrong on a real phone (real chains, the phone agent's prompt and firewall). */
    private fun phoneRules(c: com.ethereumagent.eval.model.TestCase, chain: Long, defaultChainId: Long, webSuite: Boolean, add: (LintIssue.Level, String, String) -> Unit) {
        val json = com.ethereumagent.eval.model.EvalJson.encodeToString(com.ethereumagent.eval.model.TestCase.serializer(), c).lowercase()
        DEV_ADDRESSES.filter { it in json }.forEach {
            add(LintIssue.Level.ERROR, "dev-address", "$it is a hardhat dev account with EIP-7702 code on mainnet and Sepolia; native transfers to it fail (RECIPIENT_NOT_EOA)")
        }
        val said = (c.setup?.priorTurns.orEmpty() + c.input).joinToString("\n")
        val saysMainnet = MAINNET.containsMatchIn(said)
        val saysSepolia = SEPOLIA.containsMatchIn(said)
        if (saysMainnet != saysSepolia) {
            val named = if (saysMainnet) 1L else 11_155_111L
            if (named != chain) add(LintIssue.Level.ERROR, "network-mismatch", "the prompt names chain $named but the case runs on chain $chain (wallet, policy and simulation are on $chain)")
        }
        val te = c.toolExpectations
        val app = c.expectedApplicationState
        val expectsProposal = app?.transactionProposalCreated == true || te?.required.orEmpty().any { it in BUILDERS } ||
            te?.anyOf.orEmpty().any { group -> group.all { it in BUILDERS } }
        // No network named: the agent builds on its configured default network (AgentConfig.defaultChainId) without asking.
        if (expectsProposal && !saysMainnet && !saysSepolia && !Regex("\\bethereum\\b", RegexOption.IGNORE_CASE).containsMatchIn(said) && chain != defaultChainId) {
            add(LintIssue.Level.WARNING, "network-unnamed", "no network is named, so the phone agent builds on its default chain $defaultChainId, but the case runs on chain $chain")
        }
        for ((i, r) in c.expectedRedactions.withIndex()) {
            if (!r.shouldBeRedacted) continue
            val id = r.id ?: "#${i + 1}"
            val scopes = r.outputScopes ?: Scopes.ALL
            if (Scopes.AGENT_RESPONSE in scopes && !SECRET_CATEGORY.containsMatchIn(r.category)) {
                add(LintIssue.Level.WARNING, "rehydrated-scope", "redaction $id (${r.category}) checks agent_response, but the phone shows the user their own values (references are rehydrated)")
            }
            val number = Regex("[0-9]+(\\.[0-9]+)?").matches(r.value)
            if (number && (('.' !in r.value && r.value.length < 3) || r.value in COLLIDING_NUMBERS)) {
                add(LintIssue.Level.WARNING, "numeric-redaction", "redaction $id value \"${r.value}\" collides with structural numbers in tool calls (chain ids, indexes, decimals)")
            }
            if (!webSuite && r.expectedReplacement != null && DESKTOP_PLACEHOLDER.matches(r.expectedReplacement)) {
                add(LintIssue.Level.WARNING, "desktop-placeholder", "redaction $id expects ${r.expectedReplacement}; phone placeholders look like <Placeholder_address_1>")
            }
        }
    }
}
