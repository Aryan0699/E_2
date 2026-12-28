package com.ethereumagent.agent.testclient

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.testclient.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

/** Shown in an empty Smart contracts chat. */
@Composable
internal fun ContractEmptyState(modifier: Modifier) {
    Column(
        modifier.verticalScroll(rememberScrollState()).padding(horizontal = Layout.gutter, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Tile(AppIcons.Terminal, size = 48.dp, iconSize = 24.dp)
        T("Smart contracts", AppType.Display, align = androidx.compose.ui.text.style.TextAlign.Center)
        T("Generate an OpenZeppelin standard contract, compile it with solc, scan it with Aderyn, and deploy it with your wallet.",
            AppType.Body, App.colors.text2, align = androidx.compose.ui.text.style.TextAlign.Center, modifier = Modifier.widthIn(max = 420.dp))
    }
}

/** Replaces the message composer in the Smart contracts tab: contracts are built from the Standard form, not typed prompts. */
@Composable
internal fun ContractComposer(chat: ChatController, busy: Boolean) {
    var showForm by remember(chat.sessionId) { mutableStateOf(false) }
    Centered(Modifier.padding(horizontal = Layout.gutter, vertical = 12.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            AppButton(if (busy) "Building…" else "New standard contract", { showForm = true },
                enabled = !busy, loading = busy, leading = AppIcons.Plus)
            T("Built on this device with OpenZeppelin Contracts. Nothing is sent to a model.",
                AppType.Caption, App.colors.text3, align = androidx.compose.ui.text.style.TextAlign.Center, modifier = Modifier.fillMaxWidth())
        }
    }
    if (showForm) StandardContractForm(chat) { showForm = false }
}

/** A saved build, shown in the chat under the turn that produced it. */
@Composable
internal fun ContractCard(chat: ChatController, job: ContractJob, busy: Boolean) {
    val c = App.colors
    var showCode by remember(job.id) { mutableStateOf(false) }
    var showDeploy by remember(job.id) { mutableStateOf(false) }
    val label = chat.standardCatalog.obj(job.kind)?.text("label") ?: job.kind
    val (statusText, statusFg, statusBg) = when (job.status) {
        "compiled" -> Triple("Compiled", c.success, c.successSubtle)
        "needs_fix", "needs_clarification" -> Triple("Needs changes", c.danger, c.dangerSubtle)
        "interrupted" -> Triple("Interrupted", c.warning, c.warningSubtle)
        else -> Triple("Building", c.text2, c.surface2)
    }
    AppCard(gap = 12.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Tile(AppIcons.Terminal)
            Column(Modifier.weight(1f)) {
                T(job.name.ifBlank { "Contract" }, AppType.TitleM, maxLines = 1)
                T(listOfNotNull(label, job.data.text("compiler")?.substringBefore("+")?.let { "Solidity $it" }).joinToString(" · "),
                    AppType.Caption, c.text2, maxLines = 1)
            }
            Badge(statusText, statusFg, statusBg)
        }
        if (job.status == "compiled") {
            val high = job.findings.count { it.text("severity") == "high" }
            T("${job.findings.size} analyzer finding(s)${if (high > 0) ", $high High" else ""}", AppType.Caption, if (high > 0) c.danger else c.text2)
        } else job.message?.let { T(it, AppType.Caption, c.text2) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (job.source != null) AppButton("View code", { showCode = true }, variant = ButtonVariant.Secondary, fill = false, small = true, leading = AppIcons.Eye)
            if (job.status == "compiled") AppButton("Deploy", { showDeploy = true }, fill = false, small = true, enabled = !busy, leading = AppIcons.ArrowUp)
            if (job.status == "interrupted" || job.status == "generating") {
                AppButton("Resume", { chat.resumeContract(job.id) }, variant = ButtonVariant.Secondary, fill = false, small = true,
                    enabled = !busy, leading = AppIcons.RotateCw)
            }
        }
    }
    if (showCode) ContractCodeDialog(job) { showCode = false }
    if (showDeploy && job.status == "compiled") ContractDeploymentForm(chat, job) { showDeploy = false }
}

@Composable
private fun ContractCodeDialog(job: ContractJob, dismiss: () -> Unit) {
    val c = App.colors
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    AppDialog(dismiss) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            T("${job.name}.sol", AppType.TitleM, modifier = Modifier.weight(1f), maxLines = 1)
            AppButton(if (copied) "Copied" else "Copy", { clipboard.setText(AnnotatedString(job.source.orEmpty())); copied = true },
                variant = ButtonVariant.Ghost, fill = false, small = true, leading = if (copied) AppIcons.Check else AppIcons.Copy)
        }
        val shape = RoundedCornerShape(Radius.sm)
        Box(Modifier.fillMaxWidth().heightIn(max = 380.dp).background(c.surface, shape).border(1.dp, c.border, shape)
            .verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()).padding(12.dp)) {
            SelectionContainer { T(job.source.orEmpty(), AppType.MonoBlock) }
        }
        if (job.findings.isNotEmpty()) {
            Overline("Analyzer findings")
            Column(Modifier.heightIn(max = 140.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                job.findings.forEach { finding ->
                    val high = finding.text("severity") == "high"
                    T("${finding.text("severity")?.uppercase()} · ${finding.text("title")} · line ${finding.text("line")}",
                        AppType.Caption, if (high) c.danger else c.text2)
                }
            }
        }
        AppButton("Close", dismiss, variant = ButtonVariant.Secondary)
    }
}

/** Light hint shown inside each empty field, so the user knows what kind of value it takes. */
private fun fieldHint(name: String, shape: JsonElement): String = when (name) {
    "name" -> "Text · letters and numbers, e.g. MyToken"
    "symbol" -> "Text · short ticker, e.g. MTK"
    "premint" -> "Number · tokens minted to you, e.g. 1000000"
    "baseUri", "uri" -> "URL · e.g. https://example.com/{id}.json"
    "delay" -> "Duration · e.g. 1 day"
    "period" -> "Duration · e.g. 1 week"
    "proposalThreshold" -> "Number · votes needed to propose, e.g. 0"
    "quorumPercent" -> "Number · percent from 0 to 100, e.g. 4"
    else -> when (shape) {
        JsonPrimitive("number") -> "Number"
        JsonPrimitive("boolean") -> "Yes or No"
        is JsonArray -> "Choose one"
        else -> "Text"
    }
}

private fun optionLabel(value: String): String = when (value) {
    "none" -> "None"
    "transparent" -> "Transparent proxy"
    "uups" -> "UUPS proxy"
    "ownable" -> "Ownable (single owner)"
    "roles" -> "Roles (AccessControl)"
    "erc20votes" -> "ERC-20 votes"
    "erc721votes" -> "ERC-721 votes"
    "blocknumber" -> "Block number"
    "timestamp" -> "Timestamp"
    "openzeppelin" -> "OpenZeppelin Timelock"
    else -> value
}

@Composable
private fun StandardContractForm(chat: ChatController, dismiss: () -> Unit) {
    val catalog = chat.standardCatalog
    var kind by remember { mutableStateOf(catalog.keys.first()) }
    val entry = catalog.obj(kind)
    val fields = entry?.obj("fields").orEmpty()
    val required = entry?.items("required").orEmpty().map { it.jsonPrimitive.content }.toSet()
    val values = remember(kind) { mutableStateMapOf<String, JsonElement>() }
    var useDefaults by remember(kind) { mutableStateOf(false) }
    val options = JsonObject(values.toMap())
    val firstQuestion = chat.standardQuestions(kind, options, useDefaults).firstOrNull()
    AppDialog(dismiss) {
        T("New standard contract", AppType.TitleM)
        Column(Modifier.heightIn(max = 460.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            AppDropdown("Contract type", catalog.keys.toList(), kind, { kind = it },
                { catalog.obj(it)?.text("label") ?: it })
            fields.forEach { (field, shape) ->
                val label = fieldLabel(field).replaceFirstChar(Char::uppercaseChar) + if (field in required && !(useDefaults && field !in setOf("name", "symbol", "proxyType"))) " *" else ""
                when {
                    shape == JsonPrimitive("boolean") -> AppDropdown(label, listOf(true, false),
                        (values[field] as? JsonPrimitive)?.booleanOrNull,
                        { values[field] = JsonPrimitive(it) }, { if (it) "Yes" else "No" },
                        placeholder = "Yes or No · default No")
                    shape is JsonArray -> AppDropdown(label, shape.map { it.jsonPrimitive.content },
                        (values[field] as? JsonPrimitive)?.content,
                        { values[field] = JsonPrimitive(it) }, ::optionLabel,
                        placeholder = if (field in required) "Choose one" else "Choose one · optional")
                    else -> {
                        val number = shape == JsonPrimitive("number")
                        AppTextField(label, (values[field] as? JsonPrimitive)?.content.orEmpty(), { value ->
                            if (value.isBlank()) values.remove(field) else {
                                values[field] = if (number) value.toDoubleOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(value) else JsonPrimitive(value)
                            }
                        }, placeholder = fieldHint(field, shape),
                            keyboardType = if (number || field in setOf("premint", "proposalThreshold")) KeyboardType.Decimal else KeyboardType.Text)
                    }
                }
            }
            if (kind == "governor") CheckRow(useDefaults, { useDefaults = it }, "Use Wizard defaults for missing DAO settings")
            T("* Required", AppType.Caption, App.colors.text3)
        }
        firstQuestion?.let { T(it, AppType.Caption, App.colors.text2) }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            AppButton("Cancel", dismiss, variant = ButtonVariant.Secondary, fill = false)
            AppButton("Generate", {
                chat.startStandard(kind, options, useDefaults)
                dismiss()
            }, enabled = firstQuestion == null, fill = false)
        }
    }
}

@Composable
private fun ContractDeploymentForm(chat: ChatController, job: ContractJob, dismiss: () -> Unit) {
    var chain by remember(job.id) { mutableLongStateOf(SEPOLIA) }
    val inputs = remember(job.id) { ContractDeployment.inputs(job) }
    val timelock = ContractDeployment.hasTimelock(job)
    val proxyAdmin = ContractDeployment.needsProxyAdmin(job)
    var factoryStatus by remember(chain) { mutableStateOf<String?>(null) }
    var factoryError by remember(chain) { mutableStateOf<String?>(null) }
    LaunchedEffect(chain) {
        try {
            factoryStatus = chat.contractFactoryStatus(chain)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            factoryError = error.message?.take(160) ?: "The factory could not be verified."
        }
    }
    val values = remember(job.id) {
        mutableStateMapOf<Int, String>().apply {
            (job.data.obj("constructorBindings").orEmpty() + job.data.obj("constructorInputs").orEmpty()).forEach { (index, value) ->
                index.toIntOrNull()?.let { put(it, value.jsonPrimitive.content) }
            }
        }
    }
    AppDialog(dismiss) {
        T("Deploy ${job.name}", AppType.TitleM)
        T("Deployed with CREATE2. You review and approve every step in your wallet.", AppType.Caption, App.colors.text2)
        SegmentedControl(listOf(SEPOLIA, 1L), chain, { if (it == 1L) "Ethereum Mainnet" else "Sepolia" }, { chain = it })
        Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (timelock) AppTextField("Timelock delay", values[-1].orEmpty(), { values[-1] = it },
                placeholder = "Number · seconds, e.g. 86400", keyboardType = KeyboardType.Number)
            if (proxyAdmin) AppTextField("ProxyAdmin owner", values[ContractDeployment.PROXY_ADMIN].orEmpty(),
                { values[ContractDeployment.PROXY_ADMIN] = it }, placeholder = "Address · 0x… or me", mono = true)
            for (input in inputs) {
                if (input.automatic) {
                    KV(input.name, if (input.name == "_timelock") "New Timelock" else "Connected wallet")
                } else {
                    val label = when (input.name) {
                        "_token" -> "Voting token contract"
                        "implementation" -> "Existing implementation"
                        "initializer" -> "Initializer calldata"
                        else -> input.name
                    }
                    val hint = when {
                        input.name == "initializer" -> "Bytes · 0x if intentionally empty"
                        input.type == "address" -> "Address · 0x… or me"
                        input.type.startsWith("uint") || input.type.startsWith("int") -> "Number · ${input.type}"
                        input.type == "bool" -> "true or false"
                        else -> input.type
                    }
                    AppTextField(label, values[input.index].orEmpty(), { values[input.index] = it }, placeholder = hint,
                        mono = input.type == "address" || input.type.startsWith("bytes"))
                }
            }
        }
        when (factoryStatus) {
            "setup" -> {
                Banner(BannerTone.Info, "Set up the CREATE2 factory once on ${chainName(chain)} before deploying.")
                AppButton("Review factory setup", { chat.setupContractFactory(job, chain); dismiss() })
            }
            "ready" -> AppButton("Simulate and review", {
                chat.reviewContract(job, chain, values.toMap())
                dismiss()
            }, enabled = inputs.filterNot { it.automatic }.all { !values[it.index].isNullOrBlank() } &&
                (!timelock || !values[-1].isNullOrBlank()) &&
                (!proxyAdmin || !values[ContractDeployment.PROXY_ADMIN].isNullOrBlank()))
            else -> factoryError?.let { Banner(BannerTone.Error, it) } ?: T("Checking the CREATE2 factory…", AppType.Caption, App.colors.text2)
        }
        AppButton("Cancel", dismiss, variant = ButtonVariant.Secondary)
    }
}
