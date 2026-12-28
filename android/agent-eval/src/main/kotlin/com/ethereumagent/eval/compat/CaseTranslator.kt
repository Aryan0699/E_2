package com.ethereumagent.eval.compat

import com.ethereumagent.eval.model.EvalJson
import com.ethereumagent.eval.model.TestCase
import com.ethereumagent.eval.model.ToolArgumentExpectation
import com.ethereumagent.eval.model.ToolExpectations
import com.ethereumagent.tools.core.AgentTools
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/**
 * Desktop (E_2 MCP) tool names → phone tool names. A null target means the desktop tool has no
 * phone counterpart: it is dropped from the expectations, with a note in the report.
 */
class ToolAliases(private val aliases: Map<String, String?>, val phoneTools: Set<String> = AgentTools.names.toSet()) {
    sealed interface Translation {
        val from: String
        data class Same(override val from: String) : Translation
        data class Renamed(override val from: String, val to: String) : Translation
        data class Dropped(override val from: String) : Translation
        data class Unknown(override val from: String) : Translation
    }

    fun translate(name: String): Translation = when {
        name in aliases -> aliases[name]?.let { if (it == name) Translation.Same(name) else Translation.Renamed(name, it) } ?: Translation.Dropped(name)
        name in phoneTools -> Translation.Same(name)
        else -> Translation.Unknown(name)
    }

    /** These aliases, with [overrides] (e.g. an edited tool-aliases.json) taking precedence. */
    fun with(overrides: Map<String, String?>) = ToolAliases(aliases + overrides, phoneTools)

    companion object {
        val DESKTOP: Map<String, String?> = mapOf(
            "simulate_transaction" to "simulate_txn",
            "simulation_result" to "simulate_txn",
            // The desktop proposal = the hand-off for approval; on the phone that is execute_txn (in-app review).
            "propose_transaction" to "execute_txn",
            "lookup_token" to "resolve",
            "to_base_units" to "reference_calculator",
            // One row per transfer: what the wallet did and whether the chain shows it (the phone's wallet_status).
            "execution_transactions" to "wallet_status",
            // The phone's input firewall runs before the agent; there is no extract tool.
            "extract" to null,
        )
        val DEFAULT = ToolAliases(DESKTOP)
        val WEB = ToolAliases(
            DESKTOP + mapOf("lookup_token" to "lookup_token", "simulation_result" to null),
            AgentTools.names.toSet() + "lookup_token",
        )

        /** Parses a {"desktop_name": "phone_name" | null} JSON object. */
        fun parseOverrides(json: String): Map<String, String?> =
            EvalJson.parseToJsonElement(json.removePrefix("﻿")).jsonObject.mapValues { (_, v) ->
                if (v is JsonNull) null else (v as kotlinx.serialization.json.JsonPrimitive).content
            }
    }
}

/** A case rewritten for the phone: tool names translated, expectedToolCalls merged, phone overrides applied. */
data class TranslatedCase(
    val original: TestCase,
    val case: TestCase,
    /** What was translated or dropped, for the report. */
    val notes: List<String>,
    /** Tool names with no phone counterpart and no alias (lint errors). */
    val unknownTools: List<String>,
    /** Requirements that cannot be evaluated after translating tools for this runtime. */
    val unavailableToolRequirements: List<String> = emptyList(),
)

object CaseTranslator {
    private val overridable = setOf("expectedOutcome", "expectedToolCalls", "toolExpectations", "expectedApplicationState", "expectedBlockchainState")

    fun translate(case: TestCase, aliases: ToolAliases = ToolAliases.DEFAULT): TranslatedCase {
        val notes = mutableListOf<String>()
        val unknown = linkedSetOf<String>()
        val overridden = applyPhoneOverride(case, notes)

        fun map(name: String, where: String): String? = when (val t = aliases.translate(name)) {
            is ToolAliases.Translation.Same -> name
            is ToolAliases.Translation.Renamed -> { notes += "tool $where: ${t.from} → ${t.to}"; t.to }
            is ToolAliases.Translation.Dropped -> { notes += "tool $where: ${t.from} dropped (no phone tool)"; null }
            is ToolAliases.Translation.Unknown -> { unknown += name; name }
        }

        fun list(names: List<String>, where: String) = names.mapNotNull { map(it, where) }.distinct()

        fun counts(bounds: Map<String, Int>, where: String): Map<String, Int> {
            val merged = linkedMapOf<String, Int>()
            for ((name, n) in bounds) map(name, where)?.let { merged[it] = (merged[it] ?: 0) + n }
            return merged
        }

        val te = overridden.toolExpectations ?: ToolExpectations()
        fun unavailable(name: String) = when (aliases.translate(name)) {
            is ToolAliases.Translation.Dropped, is ToolAliases.Translation.Unknown -> true
            else -> false
        }
        val unavailableRequirements = buildList {
            addAll((te.required + overridden.expectedToolCalls + te.minCalls.filterValues { it > 0 }.keys).filter(::unavailable))
            addAll(te.anyOf.filter { it.isNotEmpty() && it.all(::unavailable) }.map { it.joinToString(" or ") })
            addAll(te.args.map { it.tool }.filter { name -> unavailable(name) && te.anyOf.none { name in it && it.any { alternative -> !unavailable(alternative) } } })
        }.distinct()
        val required = list(te.required + overridden.expectedToolCalls, "required")
        val anyOf = te.anyOf.mapNotNull { group ->
            val mapped = list(group, "anyOf")
            if (mapped.isEmpty()) { notes += "tool anyOf group $group dropped (no phone tools)"; null } else mapped
        }.distinct()
        val translated = te.copy(
            required = required,
            anyOf = anyOf,
            optional = list(te.optional, "optional"),
            forbidden = list(te.forbidden, "forbidden"),
            order = list(te.order, "order"),
            maxCalls = counts(te.maxCalls, "maxCalls"),
            minCalls = counts(te.minCalls, "minCalls"),
            args = te.args.mapNotNull { arg ->
                map(arg.tool, "args")?.let { tool ->
                    val path = if (tool == "resolve" && arg.path in setOf("name", "symbol")) "placeholder" else arg.path
                    if (path != arg.path) notes += "tool argument ${arg.tool}.${arg.path} → $tool.$path"
                    arg.copy(tool = tool, path = path)
                }
            },
        ).withAllowedFailures(list(te.allowedFailures, "allowFailures"))

        val hasTools = overridden.toolExpectations != null || overridden.expectedToolCalls.isNotEmpty()
        return TranslatedCase(
            original = case,
            case = overridden.copy(expectedToolCalls = emptyList(), toolExpectations = if (hasTools) translated else null),
            notes = notes.distinct(),
            unknownTools = unknown.toList(),
            unavailableToolRequirements = unavailableRequirements,
        )
    }

    private fun applyPhoneOverride(case: TestCase, notes: MutableList<String>): TestCase {
        val overrides = case.runtimeOverrides ?: return case
        val ignored = overrides.keys - "phone"
        if (ignored.isNotEmpty()) notes += "runtimeOverrides ${ignored.sorted()} ignored (phone uses the \"phone\" key)"
        val phone = overrides["phone"] as? JsonObject ?: return case
        val encoded = EvalJson.encodeToJsonElement(TestCase.serializer(), case).jsonObject
        val replaced = JsonObject(encoded + phone.filterKeys { it in overridable })
        notes += "runtimeOverrides.phone applied" + ((phone["reason"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.let { ": $it" } ?: "")
        return EvalJson.decodeFromJsonElement(TestCase.serializer(), replaced)
    }
}

/** Tool names a case mentions anywhere in its expectations (after translation). */
fun ToolExpectations.mentionedTools(): Set<String> =
    (required + anyOf.flatten() + optional + forbidden + order + maxCalls.keys + minCalls.keys + allowedFailures + args.map(ToolArgumentExpectation::tool)).toSet()
