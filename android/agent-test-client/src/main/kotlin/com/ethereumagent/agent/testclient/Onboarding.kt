package com.ethereumagent.agent.testclient

import android.util.Log
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.testclient.ui.*
import com.ethereumagent.tools.core.PolicyScope
import com.ethereumagent.tools.core.TransferPolicy
import com.ethereumagent.tools.storage.EncryptedPolicyStore
import com.ethereumagent.wallet.contract.WalletState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private const val STEPS = 8

/** Onboarding progress, hoisted so it survives the wallet host recomposing (and process-level AppKit init). */
class OnboardingState {
    /** 0 = welcome, 1..8 = numbered steps. */
    var step by mutableIntStateOf(0)
    var accepted by mutableStateOf(false)
    var preferredChain by mutableLongStateOf(SEPOLIA)
    /** Passphrase state: null = not checked yet. */
    var passphraseConfigured by mutableStateOf<Boolean?>(null)
    var createdNow by mutableStateOf(false)
    var limitsSummary by mutableStateOf<String?>(null)
    /** The passphrase created in step 5, kept in memory only until the limits step is done. */
    var secret: CharArray? = null
    fun wipe() { secret?.fill('\u0000'); secret = null }
}

@Composable
fun Onboarding(env: UiEnv, state: OnboardingState) {
    val store = env.chat.policySettings
    LaunchedEffect(store) {
        if (state.passphraseConfigured == null) state.passphraseConfigured = runCatching { store.configured() }.getOrDefault(false)
    }
    BackHandler(enabled = state.step > 0) { state.step-- }
    Column(Modifier.fillMaxSize().background(App.colors.bg).systemBarsPadding().imePadding()) {
        when (state.step) {
            0 -> Welcome { state.step = 1 }
            1 -> Appearance(env, state)
            2 -> Features(state)
            3 -> HowItWorks(state)
            4 -> Disclaimer(state)
            5 -> ConnectWallet(env, state)
            6 -> CreatePassphrase(store, state)
            7 -> FirstLimits(env, state)
            else -> AllSet(env, state)
        }
    }
}

/** Step chrome: back + 7-segment progress + count, then overline, title and body. */
@Composable
private fun ColumnScope.Step(
    state: OnboardingState,
    overline: String,
    title: String,
    body: String? = null,
    footer: @Composable ColumnScope.() -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    Row(Modifier.fillMaxWidth().height(Layout.topBar).padding(start = 4.dp, end = Layout.gutter), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        IconBtn(AppIcons.ChevronLeft, "Back", { state.step-- }, iconSize = 24.dp)
        ProgressSteps(state.step, STEPS, Modifier.weight(1f))
        T("${state.step}/$STEPS", AppType.Caption, App.colors.text2)
    }
    Centered(Modifier.weight(1f).verticalScroll(rememberScrollState()), max = Layout.contentMaxWidth) {
        Column(Modifier.padding(top = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Overline(overline)
            T(title, AppType.Display)
            body?.let { T(it, AppType.Body, App.colors.text2) }
            content()
        }
    }
    Centered(max = Layout.contentMaxWidth) {
        Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp), horizontalAlignment = Alignment.CenterHorizontally, content = footer)
    }
}

@Composable
private fun TextCol(title: String, description: String?, modifier: Modifier = Modifier, titleStyle: androidx.compose.ui.text.TextStyle = AppType.Label) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        T(title, titleStyle)
        description?.let { T(it, AppType.Caption, App.colors.text2) }
    }
}

// 02.1
@Composable
private fun ColumnScope.Welcome(start: () -> Unit) {
    val c = App.colors
    Centered(Modifier.weight(1f).verticalScroll(rememberScrollState()), max = Layout.contentMaxWidth) {
        Column(Modifier.padding(top = 24.dp), verticalArrangement = Arrangement.spacedBy(24.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                SanctmLogo(28.dp); T("Wallet Agent", AppType.TitleM)
            }
            // A miniature of the chat: user bubble, plain assistant reply, transaction card.
            AppCard(gap = 12.dp, padding = PaddingValues(16.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Box(Modifier.background(c.bg, androidx.compose.foundation.shape.RoundedCornerShape(Radius.lg)).padding(horizontal = 14.dp, vertical = 10.dp)) {
                        T("Send 0.02 ETH to Alex on Sepolia", AppType.Body)
                    }
                }
                SanctmLogo(20.dp)
                T("I simulated it and it fits your limits. Review it, then approve in your wallet.", AppType.Body)
                AppCard(fill = c.bg, radius = Radius.md, padding = PaddingValues(horizontal = 14.dp, vertical = 6.dp), gap = 0.dp) {
                    TransferRow(c.graph[0], "0x4B2e…19aF", "Simulated · gas ≈ 0.00004 ETH", "0.02 ETH", TxStatus.READY)
                }
            }
            T("Your wallet, with an agent that asks first.", AppType.Display)
            T("Describe a transfer in plain words. The agent plans it and checks it, then your wallet asks you to approve every step.", AppType.Body, c.text2)
        }
    }
    Centered(max = Layout.contentMaxWidth) {
        Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            AppButton("Get started", start)
        }
    }
}

// Theme: three cards with a preview of the app in that theme. System is selected by default.
@Composable
private fun ColumnScope.Appearance(env: UiEnv, state: OnboardingState) = Step(state, "Appearance", "Choose a theme", "You can change this any time in Settings → General.", footer = {
    AppButton("Continue", { state.step = 2 })
}) {
    val prefs = env.chat.prefs
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        for (mode in listOf(ThemeMode.Light, ThemeMode.Dark, ThemeMode.System)) {
            ThemeCard(mode, prefs.themeMode == mode, Modifier.weight(1f)) { prefs.updateThemeMode(mode) }
        }
    }
}

@Composable
private fun ThemeCard(mode: ThemeMode, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val c = App.colors
    val shape = androidx.compose.foundation.shape.RoundedCornerShape(Radius.md)
    Column(
        modifier.clip(shape).background(if (selected) c.primarySubtle else c.bg, shape)
            .border(if (selected) 2.dp else 1.dp, if (selected) c.primary else c.border, shape)
            .selectable(selected, role = androidx.compose.ui.semantics.Role.RadioButton, onClick = onClick).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp), horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(Modifier.fillMaxWidth().height(96.dp).clip(androidx.compose.foundation.shape.RoundedCornerShape(Radius.sm)).border(1.dp, c.border, androidx.compose.foundation.shape.RoundedCornerShape(Radius.sm))) {
            when (mode) {
                ThemeMode.Light -> ThemePreview(LightAppColors, Modifier.weight(1f))
                ThemeMode.Dark -> ThemePreview(DarkAppColors, Modifier.weight(1f))
                ThemeMode.System -> { ThemePreview(LightAppColors, Modifier.weight(1f)); ThemePreview(DarkAppColors, Modifier.weight(1f)) }
            }
        }
        T(if (mode == ThemeMode.System) "System" else mode.label, AppType.Label, if (selected) c.primaryText else c.text, maxLines = 1)
    }
}

/** A tiny chat drawn with the real tokens of [p]: a user bubble, two assistant lines and the composer. */
@Composable
private fun ThemePreview(p: AppColors, modifier: Modifier) {
    Column(modifier.fillMaxHeight().background(p.bg).padding(6.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { Box(Modifier.size(28.dp, 9.dp).background(p.surface2, CircleShape)) }
        Box(Modifier.size(8.dp).background(p.primary, CircleShape))
        Box(Modifier.fillMaxWidth(0.9f).height(4.dp).background(p.text3, CircleShape))
        Box(Modifier.fillMaxWidth(0.6f).height(4.dp).background(p.text3, CircleShape))
        Spacer(Modifier.weight(1f))
        Row(Modifier.fillMaxWidth().height(14.dp).background(p.surface, CircleShape).border(1.dp, p.border, CircleShape).padding(2.dp), horizontalArrangement = Arrangement.End) {
            Box(Modifier.size(10.dp).background(p.primary, CircleShape))
        }
    }
}

// 02.2
@Composable
private fun ColumnScope.Features(state: OnboardingState) = Step(state, "What it does", "Chat to move ETH — with guardrails", footer = {
    AppButton("Continue", { state.step = 3 })
}) {
    for ((icon, title, body) in listOf(
        Triple(AppIcons.Chat, "Ask in plain language", "“Pay Sam 0.035 ETH on Sepolia.” The agent prepares the transfer for you."),
        Triple(AppIcons.Lock, "Private by default", "An on-device firewall swaps addresses, amounts and names for references before anything reaches the AI."),
        Triple(AppIcons.Shield, "Checked before you sign", "Each plan is simulated on a fresh copy of the chain and checked against your limits."),
        Triple(AppIcons.Wallet, "Your wallet stays in charge", "Keys never leave your wallet. You approve each transfer there."),
    )) Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        Tile(icon, fill = App.colors.primarySubtle, tint = App.colors.primaryText); TextCol(title, body, Modifier.weight(1f))
    }
}

// 02.3
@Composable
private fun ColumnScope.HowItWorks(state: OnboardingState) = Step(state, "How it works", "How a transfer travels", footer = {
    AppButton("Continue", { state.step = 4 })
}) {
    val c = App.colors
    val stages = listOf(
        "You ask" to "“Pay Sam 0.035 ETH on Sepolia.”",
        "Firewall redacts" to "Addresses and amounts become references before the AI sees them.",
        "Agent plans" to "It builds each transfer from references, never raw values.",
        "Simulated + policy-checked" to "Runs on a fresh copy of the chain against your limits.",
        "You review" to "Every recipient, amount and gas fee, in the app.",
        "Wallet signs" to "Approve or reject each transfer; the others still continue.",
    )
    Column {
        stages.forEachIndexed { k, (title, body) ->
            val policy = k == 3
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(Modifier.fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Box(Modifier.size(26.dp).background(if (policy) c.primary else c.primarySubtle, CircleShape), contentAlignment = Alignment.Center) {
                        T("${k + 1}", AppType.Label, if (policy) c.onPrimary else c.primaryText)
                    }
                    if (k < stages.size - 1) Box(Modifier.width(1.dp).weight(1f).background(c.borderStrong))
                }
                TextCol(title, body, Modifier.weight(1f).padding(top = 2.dp, bottom = 14.dp))
            }
        }
    }
}

// 02.4
@Composable
private fun ColumnScope.Disclaimer(state: OnboardingState) = Step(state, "Before you start", "Please read and accept", footer = {
    AppButton("Accept and continue", { state.step = 5 }, enabled = state.accepted)
    if (!state.accepted) T("Tick the box to continue", AppType.Caption, App.colors.text2)
}) {
    DisclaimerCard()
    CheckRow(state.accepted, { state.accepted = it }, "I understand and accept these risks")
}

@Composable
fun DisclaimerCard() {
    AppCard(gap = 14.dp) {
        for ((icon, text) in listOf(
            AppIcons.Alert to "Experimental software. Start on the Sepolia test network.",
            AppIcons.Info to "The AI can misunderstand you. Always read the review before confirming.",
            AppIcons.Wallet to "Approving in your wallet is final. Sent transfers can’t be reversed.",
            AppIcons.Shield to "Limits reduce risk but don’t guarantee safety. The app never holds your keys.",
        )) Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            AppIcon(icon, App.colors.text2, 20.dp); T(text, AppType.Body, modifier = Modifier.weight(1f))
        }
    }
}

// 02.5 / 02.5b
@Composable
private fun ColumnScope.ConnectWallet(env: UiEnv, state: OnboardingState) {
    val wallet = env.wallet
    val account = wallet.account
    var tried by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    if (account == null) Step(state, "Wallet", "Connect your wallet", "Uses Reown (WalletConnect) to talk to MetaMask and other wallets. Your keys and recovery phrase never leave your wallet.", footer = {
        AppButton("Connect with Reown", { tried = true; wallet.connect() }, enabled = wallet.ready, loading = wallet.state is WalletState.Connecting)
        AppButton("Skip for now", { state.step = 6 }, variant = ButtonVariant.Ghost)
    }) {
        AppCard(gap = 14.dp) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Tile(AppIcons.Wallet); TextCol("No wallet connected", "Pick the network to start on", Modifier.weight(1f))
            }
            ChipRow {
                AppChip("Sepolia · recommended", state.preferredChain == SEPOLIA, { state.preferredChain = SEPOLIA })
                AppChip("Mainnet", state.preferredChain == 1L, { state.preferredChain = 1L })
            }
        }
        val failure = wallet.state as? WalletState.Failed
        when {
            wallet.unavailableReason != null -> Banner(BannerTone.Error, "Wallet connection unavailable", wallet.unavailableReason)
            tried && failure != null -> Banner(BannerTone.Error, "Connection cancelled", "Your wallet didn’t approve the connection (${failure.message}). Try again or pick another wallet.")
            else -> Banner(BannerTone.Info, "You’ll switch to your wallet app", "Approve the connection there and come back. Nothing is signed yet.")
        }
        if (state.preferredChain == 1L) Banner(BannerTone.Warning, "Mainnet moves real ETH", "Choose Ethereum Mainnet in the network list when your wallet connects.")
    } else Step(state, "Wallet", "Wallet connected", footer = {
        AppButton("Continue", { state.step = 6 })
        AppButton("Use a different wallet", { scope.launch { runCatching { wallet.disconnect() } } }, variant = ButtonVariant.Ghost)
    }) {
        AppCard(gap = 12.dp) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Identicon(account.address, 40.dp); TextCol("Wallet", "via Reown · session active", Modifier.weight(1f))
            }
            HDivider()
            DetailRow("Account") { Address(account.address) }
            KV("Network", "${chainName(account.chainId)} · ${account.chainId}")
        }
        if (!wallet.supportedChain) Banner(BannerTone.Warning, "Unsupported network", "Transfers work on Sepolia and Ethereum Mainnet. Switch network to continue.", "Switch network", wallet.chooseNetwork)
        else Banner(BannerTone.Success, "Transfers only go from this account", "Switch network or disconnect any time in Settings → Wallet.")
    }
}

// 02.6
@Composable
private fun ColumnScope.CreatePassphrase(store: EncryptedPolicyStore, state: OnboardingState) {
    val scope = rememberCoroutineScope()
    var first by remember { mutableStateOf("") }
    var second by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    if (state.passphraseConfigured == true) {
        Step(state, "Policy protection", if (state.createdNow) "Passphrase created" else "Your policy passphrase", footer = {
            AppButton("Continue", { state.step = 7 })
        }) {
            Banner(BannerTone.Success, if (state.createdNow) "Passphrase saved on this device" else "A policy passphrase already exists on this device",
                "You’ll need it to change transfer limits. There’s no recovery — keep it somewhere safe.")
        }
        return
    }
    val tooShort = first.isNotEmpty() && first.length < EncryptedPolicyStore.MIN_LENGTH
    val blank = first.isNotEmpty() && first.none { !it.isWhitespace() }
    val mismatch = second.isNotEmpty() && second != first
    val valid = matchesNewPassphrase(first, second)
    Step(state, "Optional", "Create a policy passphrase", "Only needed if you want transfer limits. It stops anyone else loosening them on this phone. Payments work without it.", footer = {
        AppButton("Create passphrase", enabled = valid && state.passphraseConfigured == false, loading = busy, onClick = {
            val secret = first.toCharArray()
            first = ""; second = ""; busy = true; failure = null
            scope.launch {
                try {
                    store.setup(secret.copyOf())
                    Log.i("TRANSFER_POLICY", "stage=onboarding code=PASSPHRASE_CREATED")
                    state.secret = secret; state.createdNow = true; state.passphraseConfigured = true; state.step = 7
                } catch (cancelled: CancellationException) {
                    secret.fill('\u0000'); throw cancelled
                } catch (_: Exception) {
                    secret.fill('\u0000'); failure = "Could not save the policy passphrase. Try again."
                } finally { busy = false }
            }
        })
        // Limits need the passphrase, so skipping it also skips the limits step.
        AppButton("Skip for now", { first = ""; second = ""; state.step = 8 }, variant = ButtonVariant.Ghost, enabled = !busy)
        T("There’s no recovery — keep it somewhere safe.", AppType.Caption, App.colors.text2)
    }) {
        Banner(BannerTone.Warning, "Not your wallet recovery phrase", "Never type a seed phrase or private key here. Choose something new.")
        AppTextField("Passphrase", first, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) first = it }, secret = true, enabled = !busy,
            helper = "${first.length} / ${EncryptedPolicyStore.MAX_LENGTH} characters · at least ${EncryptedPolicyStore.MIN_LENGTH}",
            error = when { tooShort -> "At least ${EncryptedPolicyStore.MIN_LENGTH} characters"; blank -> "Can’t be only spaces"; else -> null })
        AppTextField("Confirm passphrase", second, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) second = it }, secret = true, enabled = !busy,
            error = if (mismatch) "Passphrases don’t match" else null)
        failure?.let { Banner(BannerTone.Error, "Not saved", it) }
    }
}

// 02.7
@Composable
private fun ColumnScope.FirstLimits(env: UiEnv, state: OnboardingState) {
    val store = env.chat.policySettings
    val account = env.wallet.account
    val chain = account?.chainId?.takeIf { it in CHAIN_NAMES } ?: state.preferredChain
    val scope = rememberCoroutineScope()
    val form = remember { PolicyForm() }
    var passphrase by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    val next = { state.wipe(); state.step = 8 }
    if (account == null) {
        Step(state, "Optional", "Set your first limits", footer = { AppButton("Continue", { state.step = 8 }) }) {
            Banner(BannerTone.Info, "Connect a wallet to set limits", "Limits belong to one wallet and network. Until you save them in Settings → Transfer policies, the agent refuses transfers.")
        }
        return
    }
    Step(state, "Optional", "Set your first limits", "For ${shortAddress(account.address)} on ${chainName(chain)}. Editable later with your passphrase.", footer = {
        AppButton("Save limits", loading = busy, enabled = !form.empty && (state.secret != null || passphrase.isNotEmpty()), onClick = {
            val rules = form.rules() ?: return@AppButton
            val secret = state.secret?.copyOf() ?: passphrase.toCharArray()
            passphrase = ""; busy = true; failure = null
            scope.launch {
                try {
                    if (store.save(PolicyScope(LOCAL_USER, account.address, chain), rules, secret)) {
                        Log.i("TRANSFER_POLICY", "stage=onboarding code=POLICY_SAVED")
                        state.limitsSummary = policySummary(rules); next()
                    } else failure = passphraseRefusal(store)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { failure = "Could not save these limits. Try again or skip for now." }
                finally { secret.fill('\u0000'); busy = false }
            }
        })
        AppButton("Skip for now", next, variant = ButtonVariant.Ghost, enabled = !busy)
    }) {
        Banner(BannerTone.Info, "Limits are optional", "Without saved limits, transfers have no caps. You can skip and set them later in Settings.")
        PolicyFields(form, enabled = !busy)
        if (state.secret == null) AppTextField("Policy passphrase", passphrase, { passphrase = it }, secret = true, enabled = !busy, helper = "Needed to save limits")
        failure?.let { Banner(BannerTone.Error, "Not saved", it) }
    }
}

// 02.8
@Composable
private fun ColumnScope.AllSet(env: UiEnv, state: OnboardingState) {
    val account = env.wallet.account
    Step(state, "All set", "You’re ready to go", footer = {
        AppButton("Start chatting", { state.wipe(); env.nav.home(); env.chat.prefs.completeOnboarding() })
    }) {
        AppCard(gap = 14.dp) {
            val rows = listOf(
                (account != null) to (if (account != null) "Wallet connected" to "${shortAddress(account.address)} · ${chainName(account.chainId)}" else "No wallet yet" to "Connect any time from the account row in the menu"),
                (state.passphraseConfigured == true) to (if (state.passphraseConfigured == true) "Policy passphrase ready" to "Required to change limits" else "No policy passphrase" to "Optional · create one in Settings to add limits"),
                (state.limitsSummary != null) to (if (state.limitsSummary != null) "Limits active" to state.limitsSummary!! else "No limits" to "Transfers have no caps · add some in Settings → Transfer policies"),
                true to ("Advanced mode off" to "Turn on in Settings to see execution traces"),
            )
            for ((ok, text) in rows) Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Tile(if (ok) AppIcons.Check else AppIcons.Info, 28.dp, 16.dp, if (ok) App.colors.successSubtle else App.colors.surface2, if (ok) App.colors.success else App.colors.text2, CircleShape)
                TextCol(text.first, text.second, Modifier.weight(1f), AppType.Label)
            }
        }
        AppCard(fill = App.colors.primarySubtle, stroke = false, gap = 6.dp) {
            T("TRY ASKING", AppType.Micro, App.colors.primaryText); T("“Check my balance”", AppType.Label)
        }
    }
}

/** Shared by onboarding and policy editing: the TransferPolicy fields in ETH. */
class PolicyForm(rules: TransferPolicy = TransferPolicy()) {
    var perTransfer by mutableStateOf(rules.transactionLimitWei?.let(::weiToEth).orEmpty())
    var daily by mutableStateOf(rules.dailyLimitWei?.let(::weiToEth).orEmpty())
    var gas by mutableStateOf(rules.gasEstimateLimitWei?.let(::weiToEth).orEmpty())
    val blocked = mutableStateListOf<String>().apply { addAll(rules.blockedRecipients.sorted()) }
    var allowContractCalls by mutableStateOf(rules.allowContractCalls)

    val empty get() = perTransfer.isBlank() && daily.isBlank() && gas.isBlank() && blocked.isEmpty() && !allowContractCalls
    fun error(value: String): String? = if (value.isBlank() || ETH.matches(value.trim())) null else "Enter an ETH amount, e.g. 0.05"
    val valid get() = listOf(perTransfer, daily, gas).all { error(it) == null }

    fun rules(): TransferPolicy? = if (!valid) null else runCatching {
        TransferPolicy(perTransfer.toWei(), daily.toWei(), gas.toWei(), blocked.map { it.lowercase() }.toSet(), allowContractCalls)
    }.getOrNull()

    private fun String.toWei(): String? = trim().takeIf { it.isNotEmpty() }?.toBigDecimal()?.movePointRight(18)?.toBigIntegerExact()?.toString()

    companion object {
        val ETH = Regex("[0-9]{1,60}(\\.[0-9]{1,18})?")
        val ADDRESS = Regex("0x[0-9a-fA-F]{40}")
    }
}

fun policySummary(rules: TransferPolicy): String = listOfNotNull(
    rules.transactionLimitWei?.let { "${weiToEth(it)} per transfer" },
    rules.dailyLimitWei?.let { "${weiToEth(it)} daily" },
    rules.gasEstimateLimitWei?.let { "gas ${weiToEth(it)}" },
    rules.blockedRecipients.size.takeIf { it > 0 }?.let { "$it blocked" },
    "Swaps enabled".takeIf { rules.allowContractCalls },
).joinToString(" · ").ifEmpty { "No limits" }

@Composable
fun PolicyFields(form: PolicyForm, enabled: Boolean, previous: TransferPolicy? = null) {
    AppTextField("Max per transfer", form.perTransfer, { form.perTransfer = it }, enabled = enabled, suffix = "ETH", keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal,
        helper = previous?.transactionLimitWei?.let { "Was ${weiToEth(it)} ETH" } ?: "Bigger transfers are skipped at simulation", error = form.error(form.perTransfer))
    AppTextField("Daily limit · rolling 24 h", form.daily, { form.daily = it }, enabled = enabled, suffix = "ETH", keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal,
        helper = "Counts what was sent in the last 24 hours · empty = no limit", error = form.error(form.daily))
    AppTextField("Max gas per transfer", form.gas, { form.gas = it }, enabled = enabled, suffix = "ETH", keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal,
        helper = "Compared with the simulator’s gas estimate", error = form.error(form.gas))
    SettingsRow(null, "Allow swaps and token approvals", "Applies on this wallet and network", null) {
        AppToggle(form.allowContractCalls, { if (enabled) form.allowContractCalls = it }, "Allow swaps and token approvals")
    }
    BlockedList(form, enabled)
}

@Composable
private fun BlockedList(form: PolicyForm, enabled: Boolean) {
    var adding by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }
    Overline("Blocked recipients")
    if (form.blocked.isEmpty() && !adding) T("None yet", AppType.Caption, App.colors.text2)
    if (form.blocked.isNotEmpty()) AppCard(padding = PaddingValues(horizontal = 12.dp, vertical = 4.dp), gap = 0.dp) {
        for (address in form.blocked.toList()) Row(verticalAlignment = Alignment.CenterVertically) {
            T(shortAddress(address), AppType.Mono, modifier = Modifier.weight(1f))
            IconBtn(AppIcons.Trash2, "Remove ${shortAddress(address)}", { form.blocked.remove(address) }, tint = App.colors.danger, enabled = enabled)
        }
    }
    if (adding) {
        val bad = draft.isNotBlank() && !PolicyForm.ADDRESS.matches(draft.trim())
        AppTextField("Address to block", draft, { draft = it }, mono = true, placeholder = "0x…", error = if (bad) "Enter a full 0x address (40 hex characters)" else null)
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            AppButton("Cancel", { adding = false; draft = "" }, Modifier.weight(1f), ButtonVariant.Secondary)
            AppButton("Add", {
                val value = draft.trim().lowercase()
                if (value !in form.blocked) form.blocked.add(value)
                adding = false; draft = ""
            }, Modifier.weight(1f), enabled = PolicyForm.ADDRESS.matches(draft.trim()))
        }
    } else if (enabled) AppChip("+ Add address", false, { adding = true })
}
