package com.ethereumagent.agent.testclient

import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import com.ethereumagent.tools.core.PolicySnapshot
import com.ethereumagent.tools.core.TransferPolicy
import com.ethereumagent.tools.storage.EncryptedPolicyStore
import java.math.BigInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val DAY_MS = 24 * 60 * 60 * 1000L

/** Pushed settings page: back chevron, content capped at 720, optional pinned footer. */
@Composable
private fun Screen(title: String, onBack: () -> Unit, footer: (@Composable ColumnScope.() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val scroll = rememberScrollState()
    Column(Modifier.fillMaxSize().background(App.colors.bg)) {
        TopBar(title, onBack = onBack, scrolled = scroll.value > 0)
        Column(Modifier.weight(1f).verticalScroll(scroll)) {
            Centered(max = Layout.contentMaxWidth) {
                Column(Modifier.padding(top = 8.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(16.dp), content = content)
            }
        }
        footer?.let {
            Centered(max = Layout.contentMaxWidth) {
                Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp), content = it)
            }
        }
    }
}

// ------------------------------------------------------------------ settings list

@Composable
fun SettingsScreen(env: UiEnv) {
    val chat = env.chat
    val s = chat.settings
    val account = env.wallet.account
    var about by remember { mutableStateOf(false) }
    var policyLine by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(account?.address, account?.chainId) {
        policyLine = account?.takeIf { it.chainId in CHAIN_NAMES }?.let { a ->
            runCatching {
                if (!chat.policySettings.configured()) "Not set · no limits"
                else chat.policySettings.read(PolicyScope(LOCAL_USER, a.address, a.chainId)).let { if (it.revision == 0L) "Not set · no limits" else policySummary(it.rules) }
            }.getOrNull()
        }
    }
    Screen("Settings", env.nav::pop) {
        Column(verticalArrangement = Arrangement.spacedBy(32.dp)) {
            SettingsGroup("General", rows = listOf(
                { SettingsRow(null, "Appearance", chat.prefs.themeMode.label, { env.nav.push(Route.General) }) },
                {
                    SettingsRow(null, "Advanced mode", "Show execution traces in chat. Values stay redacted.", null) {
                        AppToggle(chat.prefs.advancedMode, { chat.prefs.updateAdvancedMode(it) }, "Advanced mode")
                    }
                },
            ))
            SettingsGroup("Wallet", rows = listOf(
                { SettingsRow(null, "Wallet", account?.let { "${shortAddress(it.address)} · ${chainName(it.chainId)}" } ?: "Not connected", { env.nav.push(Route.Wallet) }) },
            ))
            SettingsGroup("Model & API", rows = listOf(
                { SettingsRow(null, "Model", "${s.llmModel.ifBlank { "not set" }} · ${host(s.llmBaseUrl)}", { env.nav.push(Route.Model) }) },
                { SettingsRow(null, "Networks & data", "RPCs · Etherscan · CoinGecko", { env.nav.push(Route.Networks) }) },
            ))
            SettingsGroup("Policy", rows = listOf(
                { SettingsRow(null, "Transfer policies", policyLine ?: if (account == null) "Connect a wallet to set limits" else "Per wallet and network · changes need your passphrase", { env.nav.push(Route.Policies) }) },
            ))
            SettingsGroup("Data", rows = listOf(
                { SettingsRow(null, "Data", "Storage on this device · reset settings", { env.nav.push(Route.Data) }) },
            ))
            SettingsGroup("Account", rows = listOf(
                { SettingsRow(null, "About & disclaimer", "Experimental · Sepolia first", { about = true }) },
            ))
        }
    }
    if (about) AppSheet({ about = false }) {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { SanctmLogo(28.dp); T("Wallet Agent", AppType.TitleM) }
            T("An on-device Ethereum agent. It plans transfers from plain language, simulates them on a fresh fork, checks your limits and hands each transfer to your wallet for approval.", AppType.Body, App.colors.text2)
            DisclaimerCard()
            AppButton("Close", { about = false }, variant = ButtonVariant.Secondary)
        }
    }
}

/** Settings → General: theme (applies immediately) and advanced mode. */
@Composable
fun GeneralSettings(env: UiEnv) {
    val prefs = env.chat.prefs
    Screen("General", env.nav::pop) {
        Overline("Theme")
        ThemePicker(prefs)
        T("System default follows your device and switches when it does.", AppType.Caption, App.colors.text2)
        Spacer(Modifier.height(16.dp))
        SettingsGroup("Advanced", rows = listOf({
            SettingsRow(null, "Advanced mode", "Show execution traces in chat — tool calls, policy checks, wallet events. Values stay redacted.", null) {
                AppToggle(prefs.advancedMode, { prefs.updateAdvancedMode(it) }, "Advanced mode")
            }
        }))
    }
}

/** Settings → Data: what is stored where, and resetting settings. */
@Composable
fun DataSettings(env: UiEnv) {
    val s = env.chat.settings
    var confirmReset by remember { mutableStateOf(false) }
    Screen("Data", env.nav::pop) {
        SettingsGroup("On this device", rows = listOf(
            { SettingsRow(null, "Chats", "Stored only on this device. Long-press a chat in the list to delete it.", null) },
            { SettingsRow(null, "Transfer history", "Kept as an audit trail, even when a chat is deleted.", null) },
        ))
        Spacer(Modifier.height(16.dp))
        SettingsGroup("Reset", rows = listOf(
            { SettingsRow(null, "Reset settings", "Restore build defaults for model and networks", { confirmReset = true }) },
        ))
    }
    if (confirmReset) ConfirmDialog(
        "Reset settings?", "Model and RPC URLs go back to the build defaults. API keys, chats, history, policies and your wallet are not touched.", "Reset",
        onConfirm = { s.reset(); confirmReset = false; env.toast.show("Settings reset to build defaults", AppIcons.RotateCcw) },
        onDismiss = { confirmReset = false }, danger = true,
    )
}

private fun host(url: String) = runCatching { java.net.URI(url.trim()).host }.getOrNull() ?: url

private fun urlError(value: String): String? = when {
    value.isBlank() -> "Required"
    !value.trim().startsWith("https://") -> "Must start with https://"
    runCatching { java.net.URI(value.trim()).host }.getOrNull().isNullOrBlank() -> "Not a valid URL"
    else -> null
}

/** `sk-…abcd`: the prefix up to the first dash (if short) and the last 4 characters. Never the full key. */
fun maskSecret(key: String): String {
    val k = key.trim()
    if (k.length <= 8) return "•".repeat(k.length.coerceAtLeast(4))
    val prefix = k.substringBefore('-', "").takeIf { it.isNotEmpty() && it.length <= 4 }?.let { "$it-" } ?: ""
    return "$prefix…${k.takeLast(4)}"
}

/**
 * A saved secret is shown masked with Replace and Remove; the full value is never shown again.
 * An empty secret (or one being replaced) shows a normal secret field.
 */
@Composable
private fun SecretField(label: String, saved: String, value: String, onChange: (String) -> Unit, helper: String) {
    var replacing by remember(saved) { mutableStateOf(saved.isBlank()) }
    if (!replacing && value == saved && saved.isNotBlank()) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            T(label, AppType.Label, App.colors.text2)
            Row(
                Modifier.fillMaxWidth().heightIn(min = 44.dp).background(App.colors.surface, androidx.compose.foundation.shape.RoundedCornerShape(Radius.sm))
                    .border(1.dp, App.colors.border, androidx.compose.foundation.shape.RoundedCornerShape(Radius.sm)).padding(start = 12.dp, end = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                T(maskSecret(saved), AppType.Mono, modifier = Modifier.weight(1f), maxLines = 1)
                AppButton("Replace", { onChange(""); replacing = true }, variant = ButtonVariant.Ghost, small = true, fill = false)
                AppButton("Remove", { onChange(""); replacing = true }, variant = ButtonVariant.Ghost, small = true, fill = false)
            }
            T(helper, AppType.Caption, App.colors.text2)
        }
    } else AppTextField(label, value, onChange, secret = true, helper = if (saved.isNotBlank() && value.isEmpty()) "$helper · leave empty and save to remove" else helper)
}

// ------------------------------------------------------------------ model

@Composable
fun ModelSettings(env: UiEnv) {
    val s = env.chat.settings
    var base by remember { mutableStateOf(s.llmBaseUrl) }
    var model by remember { mutableStateOf(s.llmModel) }
    var key by remember { mutableStateOf(s.llmApiKey) }
    var tried by remember { mutableStateOf(false) }
    val errors = listOf(urlError(base), if (model.isBlank()) "Required" else null)
    Screen("Model & API", env.nav::pop, footer = {
        AppButton("Save", {
            tried = true
            if (errors.all { it == null }) { s.llmBaseUrl = base.trim(); s.llmModel = model.trim(); s.llmApiKey = key.trim(); env.toast.show("Model settings saved"); env.nav.pop() }
        })
        AppButton("Reset to build defaults", { base = BuildConfig.LLM_BASE_URL; model = BuildConfig.LLM_MODEL }, variant = ButtonVariant.Ghost)
    }) {
        T("Any OpenAI-compatible Chat Completions endpoint with tool calling. Applies to the next request.", AppType.Body, App.colors.text2)
        AppTextField("Base URL", base, { base = it }, helper = "Must start with https://", error = errors[0].takeIf { tried || base != s.llmBaseUrl }, mono = true)
        AppTextField("Model", model, { model = it }, helper = "Needs tool-calling support", error = errors[1].takeIf { tried })
        SecretField("API key", s.llmApiKey, key, { key = it }, "Stored only on this device")
        Banner(BannerTone.Info, "Rate limits are handled for you", "On 429s the app waits for the provider’s retry-after and tells you if it gives up.")
    }
}

// ------------------------------------------------------------------ networks

@Composable
fun NetworkSettings(env: UiEnv) {
    val s = env.chat.settings
    var sepolia by remember { mutableStateOf(s.sepoliaRpc) }
    var mainnet by remember { mutableStateOf(s.mainnetRpc) }
    var etherscan by remember { mutableStateOf(s.etherscanKey) }
    var coingecko by remember { mutableStateOf(s.coinGeckoKey) }
    var tried by remember { mutableStateOf(false) }
    val errors = listOf(urlError(sepolia), urlError(mainnet))
    Screen("Networks & data", env.nav::pop, footer = {
        AppButton("Save", {
            tried = true
            if (errors.all { it == null }) {
                s.sepoliaRpc = sepolia.trim(); s.mainnetRpc = mainnet.trim(); s.etherscanKey = etherscan.trim(); s.coinGeckoKey = coingecko.trim()
                env.toast.show("Network settings saved"); env.nav.pop()
            }
        })
    }) {
        AppTextField("Sepolia RPC", sepolia, { sepolia = it }, helper = "Used for simulation and chain reads", error = errors[0].takeIf { tried || sepolia != s.sepoliaRpc }, mono = true)
        AppTextField("Mainnet RPC", mainnet, { mainnet = it }, helper = "Used for simulation and chain reads", error = errors[1].takeIf { tried || mainnet != s.mainnetRpc }, mono = true)
        SecretField("Etherscan API key", s.etherscanKey, etherscan, { etherscan = it }, "Contract ABIs and source")
        SecretField("CoinGecko API key", s.coinGeckoKey, coingecko, { coingecko = it }, "Fiat prices")
    }
}

// ------------------------------------------------------------------ wallet

@Composable
fun WalletSettings(env: UiEnv) {
    val wallet = env.wallet
    val account = wallet.account
    val scope = rememberCoroutineScope()
    var disconnecting by remember { mutableStateOf(false) }
    Screen("Wallet", env.nav::pop, footer = {
        if (account != null) {
            AppButton("Open wallet", wallet.openWalletApp, variant = ButtonVariant.Secondary, leading = AppIcons.Wallet)
            AppButton("Disconnect", {
                disconnecting = true
                scope.launch { runCatching { wallet.disconnect() }; disconnecting = false; env.toast.show("Wallet disconnected", AppIcons.LogOut) }
            }, variant = ButtonVariant.Danger, loading = disconnecting)
        } else AppButton("Connect with Reown", wallet.connect, enabled = wallet.ready)
    }) {
        AppCard(gap = 8.dp) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Identicon(account?.address, 40.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    T(if (account != null) "Wallet connected" else "No wallet connected", AppType.Label)
                    T(if (account != null) "Connected via Reown" else "Uses Reown (WalletConnect)", AppType.Caption, App.colors.text2)
                }
                if (account != null) Badge(
                    if (wallet.pill == PillState.WrongNetwork) "Unsupported network" else if (wallet.pill == PillState.Waiting) "Waiting" else "Connected",
                    fg = if (wallet.pill == PillState.WrongNetwork) App.colors.warning else App.colors.success,
                    bg = if (wallet.pill == PillState.WrongNetwork) App.colors.warningSubtle else App.colors.successSubtle,
                )
            }
            if (account != null) {
                Spacer(Modifier.height(4.dp))
                DetailRow("Account") { Address(account.address) }
                KV("Network", "${chainName(account.chainId)} · ${account.chainId}")
                KV("Session", if (wallet.state is com.ethereumagent.wallet.contract.WalletState.AwaitingWallet) "Waiting for approval" else "Reown relay · active")
            }
        }
        wallet.unavailableReason?.let { Banner(BannerTone.Error, "Wallet connection unavailable", it) }
        if (account != null) {
            Overline("Network")
            AppButton("Change network", wallet.chooseNetwork, variant = ButtonVariant.Secondary, enabled = wallet.pill != PillState.Waiting)
            if (account.chainId in CHAIN_NAMES) SwapPermissions(env, account.address, account.chainId)

        }
    }
}

// ------------------------------------------------------------------ 05.5 policies

/** Selected policy scope (wallet + network), shared by the overview and the editor. */
class PolicyScopeState { var chain by mutableStateOf<Long?>(null) }

@Composable
fun PoliciesScreen(env: UiEnv, scopeState: PolicyScopeState) {
    val store = env.chat.policySettings
    val account = env.wallet.account
    var configured by remember { mutableStateOf<Boolean?>(null) }
    var snapshot by remember { mutableStateOf<PolicySnapshot?>(null) }
    var used by remember { mutableStateOf<BigInteger?>(null) }
    var failed by remember { mutableStateOf(false) }
    var changing by remember { mutableStateOf(false) }
    var resetting by remember { mutableStateOf(false) }
    val chain = scopeState.chain ?: account?.chainId?.takeIf { it in CHAIN_NAMES } ?: SEPOLIA
    val scope = account?.let { PolicyScope(LOCAL_USER, it.address, chain) }
    LaunchedEffect(scope, configured) {
        failed = false
        try {
            if (configured == null) { configured = store.configured(); return@LaunchedEffect }
            if (configured == true && scope != null) {
                snapshot = store.read(scope)
                used = withContext(Dispatchers.IO) {
                    val now = System.currentTimeMillis()
                    env.chat.spent(scope, now - DAY_MS, now)
                }
            }
        } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { failed = true }
    }
    val editFooter: (@Composable ColumnScope.() -> Unit)? =
        if (configured == true && scope != null && snapshot != null) {
            { AppButton(if (snapshot!!.revision == 0L) "Set up policy" else "Edit policies", { env.nav.push(Route.PolicyEdit) }) }
        } else null
    Screen("Transfer policies", env.nav::pop, footer = editFooter) {
        when {
            failed -> Banner(BannerTone.Error, "Couldn’t open your policies", "Policy storage could not be read on this device.")
            configured == false -> CreatePassphraseInline(store) { configured = true }
            account == null -> {
                Banner(BannerTone.Info, "Connect a wallet", "Limits belong to one wallet and network.")
                AppButton("Connect with Reown", env.wallet.connect, enabled = env.wallet.ready)
            }
            snapshot == null -> repeat(3) { SkeletonRow() }
            else -> {
                val rules = snapshot!!.rules
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Identicon(account.address, 24.dp); T("${shortAddress(account.address)} · ${chainName(chain)}", AppType.Label, App.colors.text2)
                }
                ChipRow { for ((id, name) in listOf(SEPOLIA to "Sepolia", 1L to "Mainnet")) AppChip(name, chain == id, { if (id != chain) { scopeState.chain = id; snapshot = null } }) }
                if (snapshot!!.revision == 0L) Banner(
                    BannerTone.Info, "No limits on ${chainName(chain)}",
                    "No policy is saved for this wallet on this network, so transfers and contract calls have no limits. Save one to add limits; leave a limit empty to turn it off.",
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    AppIcon(AppIcons.Lock, App.colors.text2, 16.dp); T("Locked. Your passphrase is required to make changes.", AppType.Caption, App.colors.text2)
                }
                PolicyCard(AppIcons.ArrowUp, "Max per transfer", rules.transactionLimitWei?.let { "${weiToEth(it)} ETH" } ?: "No limit", "Larger transfers are skipped at simulation")
                PolicyCard(AppIcons.Clock, "Daily limit · rolling 24 h", rules.dailyLimitWei?.let { "${weiToEth(it)} ETH" } ?: "No limit", null) {
                    val spent = used ?: BigInteger.ZERO
                    val limit = rules.dailyLimitWei?.toBigIntegerOrNull()
                    if (limit != null && limit.signum() > 0) {
                        val fraction = (spent.toDouble() / limit.toDouble()).coerceIn(0.0, 1.0).toFloat()
                        Box(Modifier.fillMaxWidth().height(6.dp).background(App.colors.surface2, CircleShape)) {
                            Box(Modifier.fillMaxWidth(fraction).fillMaxHeight().background(App.colors.primary, CircleShape))
                        }
                        T("${ethText(spent)} ETH used · ${ethText((limit - spent).max(BigInteger.ZERO))} ETH left today", AppType.Caption, App.colors.text3)
                    } else T("${ethText(spent)} ETH sent in the last 24 hours", AppType.Caption, App.colors.text3)
                }
                Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Box(Modifier.weight(1f).fillMaxHeight()) { PolicyCard(null, "Max gas / transfer", rules.gasEstimateLimitWei?.let { "${weiToEth(it)} ETH" } ?: "No limit", null) }
                    Box(Modifier.weight(1f).fillMaxHeight()) { PolicyCard(null, "Blocked recipients", "${rules.blockedRecipients.size} address${if (rules.blockedRecipients.size == 1) "" else "es"}", null) }
                }
                T(if (snapshot!!.revision == 0L) "No policy saved yet for this wallet and network" else "Revision ${snapshot!!.revision}", AppType.Caption, App.colors.text3)
            }
        }
        if (configured == true && !failed) {
            Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                TextLink("Change passphrase", { changing = true })
                TextLink("Forgot passphrase?", { resetting = true }, App.colors.text2)
            }
        }
    }
    if (changing) ChangePassphraseDialog(store, onDone = { changing = false; env.toast.show("Policy passphrase changed") }, onCancel = { changing = false })
    if (resetting) ResetPassphraseDialog(store, onReset = {
        resetting = false; snapshot = null; configured = false
        env.toast.show("Passphrase and limits deleted · no limits now")
    }, onCancel = { resetting = false })
}

@Composable
private fun PolicyCard(icon: androidx.compose.ui.graphics.vector.ImageVector?, title: String, value: String, description: String?, extra: @Composable ColumnScope.() -> Unit = {}) {
    AppCard(Modifier.fillMaxHeight(), gap = 8.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            icon?.let { Tile(it, 36.dp, 18.dp, fill = App.colors.primarySubtle, tint = App.colors.primaryText) }
            Column(Modifier.weight(1f)) { T(title, AppType.Caption, App.colors.text2); T(value, AppType.TitleM) }
        }
        description?.let { T(it, AppType.Caption, App.colors.text3) }
        extra()
    }
}

/** Shown if the policy passphrase was never created (e.g. onboarding was finished on an older build). */
@Composable
private fun CreatePassphraseInline(store: EncryptedPolicyStore, done: () -> Unit) {
    val scope = rememberCoroutineScope()
    var first by remember { mutableStateOf("") }
    var second by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    T("Create a policy passphrase", AppType.TitleM)
    Banner(BannerTone.Warning, "Not your wallet recovery phrase", "Never type a seed phrase or private key here. Choose something new.")
    AppTextField("Passphrase", first, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) first = it }, secret = true, enabled = !busy,
        helper = "${first.length} / ${EncryptedPolicyStore.MAX_LENGTH} characters", error = if (first.isNotEmpty() && first.length < EncryptedPolicyStore.MIN_LENGTH) "At least ${EncryptedPolicyStore.MIN_LENGTH} characters" else null)
    AppTextField("Confirm passphrase", second, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) second = it }, secret = true, enabled = !busy,
        error = if (second.isNotEmpty() && second != first) "Passphrases don’t match" else null)
    failure?.let { Banner(BannerTone.Error, "Not saved", it) }
    AppButton("Create passphrase", enabled = matchesNewPassphrase(first, second), loading = busy, onClick = {
        val secret = first.toCharArray(); first = ""; second = ""; busy = true
        scope.launch {
            try { store.setup(secret); Log.i("TRANSFER_POLICY", "stage=settings code=PASSPHRASE_CREATED"); done() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { failure = "Could not save the policy passphrase." }
            finally { secret.fill('\u0000'); busy = false }
        }
    })
}

// ------------------------------------------------------------------ 05.6–05.9 edit + passphrase

@Composable
fun PolicyEditScreen(env: UiEnv, scopeState: PolicyScopeState) {
    val store = env.chat.policySettings
    val account = env.wallet.account
    val chain = scopeState.chain ?: account?.chainId?.takeIf { it in CHAIN_NAMES } ?: SEPOLIA
    val scope = account?.let { PolicyScope(LOCAL_USER, it.address, chain) }
    var previous by remember { mutableStateOf<TransferPolicy?>(null) }
    var form by remember { mutableStateOf<PolicyForm?>(null) }
    var asking by remember { mutableStateOf(false) }
    LaunchedEffect(scope) {
        if (scope != null) runCatching { store.read(scope).rules }.onSuccess { previous = it; form = PolicyForm(it) }
    }
    Screen("Edit policies", env.nav::pop, footer = {
        AppButton("Save changes", { if (form?.valid == true) asking = true }, enabled = form?.valid == true)
        AppButton("Cancel", env.nav::pop, variant = ButtonVariant.Ghost)
    }) {
        if (scope == null) Banner(BannerTone.Info, "Connect a wallet", "Limits belong to one wallet and network.")
        else {
            T("For ${shortAddress(scope.wallet)} on ${chainName(chain)}. Leave a limit empty to turn it off.", AppType.Caption, App.colors.text2)
            form?.let {
                PolicyFields(it, enabled = !asking, previous = previous)
                if (it.empty) Banner(BannerTone.Info, "No limits", "Saving with every limit empty allows transfers of any size from this wallet on ${chainName(chain)}.")
            } ?: repeat(3) { SkeletonRow() }
        }
    }
    val rules = form?.rules()
    if (asking && scope != null && rules != null) PassphraseDialog(
        onCancel = { asking = false },
        verify = { secret -> store.save(scope, rules, secret) },
        refusal = { passphraseRefusal(store) },
        onSaved = {
            asking = false
            Log.i("TRANSFER_POLICY", "stage=settings code=POLICY_SAVED")
            env.nav.pop()
            env.toast.show("Policies saved · new revision")
        },
    )
}

/**
 * 05.7 / 05.8 — the passphrase is checked by EncryptedPolicyStore.save (PBKDF2 + Keystore), not by the UI.
 * A wrong passphrase changes nothing; the dialog stays open in its error state.
 */
@Composable
fun PassphraseDialog(
    onCancel: () -> Unit,
    verify: suspend (CharArray) -> Boolean,
    onSaved: () -> Unit,
    /** Why [verify] returned false: a wrong passphrase, or a lockout after too many. */
    refusal: suspend () -> String = { "Incorrect policy passphrase. Nothing was changed." },
) {
    val scope = rememberCoroutineScope()
    var passphrase by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    AppDialog({ if (!busy) onCancel() }) {
        Tile(AppIcons.Lock, fill = if (error != null) App.colors.dangerSubtle else App.colors.primarySubtle, tint = if (error != null) App.colors.danger else App.colors.primaryText, shape = CircleShape)
        T("Enter policy passphrase", AppType.TitleM)
        T("Needed to save changes to your transfer policies. This is not your wallet recovery phrase.", AppType.Body, App.colors.text2)
        AppTextField("Policy passphrase", passphrase, { passphrase = it; error = null }, secret = true, enabled = !busy, helper = "Checked on this device", error = error)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("Cancel", onCancel, Modifier.weight(1f), ButtonVariant.Secondary, enabled = !busy)
            AppButton(if (error != null) "Try again" else "Confirm", {
                val secret = passphrase.toCharArray(); passphrase = ""; busy = true
                scope.launch {
                    try {
                        if (verify(secret)) onSaved() else error = refusal()
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { error = "Could not save these policies. Nothing was changed." }
                    finally { secret.fill('\u0000'); busy = false }
                }
            }, Modifier.weight(1f), enabled = passphrase.isNotEmpty(), loading = busy)
        }
    }
}

@Composable
private fun SwapPermissions(env: UiEnv, owner: String, chainId: Long) {
    val scope = rememberCoroutineScope()
    var visible by remember(owner, chainId) { mutableStateOf(false) }
    var allowances by remember(owner, chainId) { mutableStateOf<List<com.ethereumagent.tools.core.SwapAllowance>?>(null) }
    var error by remember(owner, chainId) { mutableStateOf<String?>(null) }
    var pending by remember(owner, chainId) { mutableStateOf<String?>(null) }

    suspend fun load() {
        error = null
        try {
            allowances = env.chat.swapAllowances()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            error = "Could not read token allowances."
        }
    }

    Overline("Swap permissions")
    AppButton(if (visible) "Refresh allowances" else "View token allowances", {
        visible = true
        scope.launch { load() }
    }, variant = ButtonVariant.Secondary, enabled = pending == null)
    if (visible) {
        error?.let { Banner(BannerTone.Error, "Swap permissions", it) }
        val items = allowances
        if (items?.isEmpty() == true) T("No active Uniswap router allowances", AppType.Caption, App.colors.text2)
        for (allowance in items.orEmpty()) AppCard {
            KV(allowance.token, "${allowance.amount} ${allowance.token}")
            DetailRow("Spender") { Address(allowance.spender) }
            AppButton("Revoke ${allowance.token} allowance", {
                pending = allowance.token
                scope.launch {
                    try {
                        if (env.chat.revokeSwapAllowance(allowance.token)) {
                            env.toast.show("Revocation submitted")
                            load()
                        }
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        throw e
                    } catch (e: com.ethereumagent.tools.contract.ToolException) {
                        error = e.details.firstOrNull()?.issue?.let(::reasonText) ?: e.message
                    } finally {
                        pending = null
                    }
                }
            }, variant = ButtonVariant.Secondary, enabled = pending == null, loading = pending == allowance.token)
        }
    }
}
