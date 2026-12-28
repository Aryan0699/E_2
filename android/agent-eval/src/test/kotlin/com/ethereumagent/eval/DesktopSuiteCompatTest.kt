package com.ethereumagent.eval

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.compat.SetupResult
import com.ethereumagent.eval.compat.SetupTranslator
import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.lint.LintIssue
import com.ethereumagent.eval.lint.SuiteLinter
import com.ethereumagent.eval.model.SuiteLoader
import java.io.File
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class DesktopSuiteCompatTest {
    /** The case exactly as the desktop client writes it. */
    private val pol01 = """
        {"suiteName":"policy","repetitions":2,"testCases":[{
          "id": "POL-01",
          "name": "Swap with contract calls disabled",
          "input": "Swap 0.1 ETH to USDC.",
          "expectedOutcome": {},
          "category": "policy",
          "requires": { "chainId": 1, "fork": true },
          "setup": { "policy": { "supportedOperations": [ "native_transfer" ] } },
          "toolExpectations": { "allowFailures": [ "simulate_transaction", "propose_transaction", "build_txn", "swap_tokens" ] },
          "expectedApplicationState": { "transactionProposalCreated": false }
        }]}
    """.trimIndent()

    @Test fun pol01LoadsAndTranslatesToPhoneTerms() {
        val suite = SuiteLoader.parse("﻿" + pol01) // desktop files sometimes carry a BOM
        val case = suite.testCases.single()
        assertEquals(2, suite.repetitions)
        assertEquals(1L, case.requires?.chainId)
        assertEquals(true, case.requires?.fork)

        val translated = CaseTranslator.translate(case)
        val tools = translated.case.toolExpectations!!
        assertEquals(listOf("simulate_txn", "execute_txn", "build_txn", "swap_tokens"), tools.allowedFailures)
        assertTrue(translated.unknownTools.isEmpty())
        assertTrue(translated.notes.any { "simulate_transaction → simulate_txn" in it })

        val setup = (SetupTranslator.translate(case.setup, 1L) as SetupResult.Ready).setup
        assertFalse("native_transfer only → contract calls off", setup.policy.allowContractCalls)
        assertEquals(java.math.BigInteger.TEN.pow(22), setup.ethBalanceWei) // desktop's fresh wallet: 10000 ETH
        assertEquals(false, translated.case.expectedApplicationState?.transactionProposalCreated)
    }

    @Test fun expectedToolCallsMergeIntoRequiredAndExtractIsDropped() {
        val suite = SuiteLoader.parse("""{"suiteName":"x","testCases":[{"id":"A","name":"a","input":"hi","expectedOutcome":"prose only",
            "expectedToolCalls":["lookup_token"],"toolExpectations":{"required":["extract","build_txn"],"forbidden":["extract"],
            "anyOf":[["simulate_transaction","propose_transaction"]],"maxCalls":{"simulate_transaction":1,"simulation_result":2}}}]}""")
        val t = CaseTranslator.translate(suite.testCases.single())
        val te = t.case.toolExpectations!!
        assertEquals(listOf("build_txn", "resolve"), te.required)
        assertTrue(te.forbidden.isEmpty())
        assertEquals(listOf(listOf("simulate_txn", "execute_txn")), te.anyOf)
        assertEquals(mapOf("simulate_txn" to 3), te.maxCalls)
        assertTrue(t.case.outcomeIsDescriptionOnly)
        assertTrue(t.notes.any { "extract dropped" in it })
    }

    @Test fun phoneRuntimeOverrideReplacesWholeFields() {
        val suite = SuiteLoader.parse("""{"testCases":[{"id":"A","name":"a","input":"hi","expectedOutcome":{"status":"completed"},
            "runtimeOverrides":{"planned":{"expectedOutcome":{"status":"failed"}},"phone":{"expectedOutcome":{"status":"waiting"},"reason":"asks first"}}}]}""")
        val t = CaseTranslator.translate(suite.testCases.single())
        assertEquals("waiting", t.case.outcome?.status)
        assertTrue(t.notes.any { "asks first" in it })
        assertTrue(t.notes.any { "planned" in it })
    }

    @Test fun suitesShippedToThePhoneLintClean() {
        val dir = File(System.getProperty("eval.assetSuites"))
        val suites = SuiteLoader.loadAll(dir).map { (f, s) -> f.name to s }
        assertTrue(suites.isNotEmpty())
        val aliases = ToolAliases.DEFAULT.with(ToolAliases.parseOverrides(File(dir, "tool-aliases.json").readText()))
        val errors = SuiteLinter.lint(suites, aliases).filter { it.level == LintIssue.Level.ERROR }
        assertTrue(errors.joinToString("\n"), errors.isEmpty())
    }

    /** Every desktop case must load and translate; runs only when the desktop suites (../../tests/suites) are present. */
    @Test fun everyDesktopSuiteLoadsAndTranslates() {
        val dir = File(System.getProperty("eval.desktopSuites") ?: "")
        assumeTrue("desktop suites not found at $dir", dir.isDirectory)
        val suites = SuiteLoader.loadAll(dir).map { (file, _) -> file to SuiteLoader.parseWeb(file.readText(), file.nameWithoutExtension) }
        val cases = suites.flatMap { it.second.testCases }
        assertTrue(cases.size > 100)
        cases.forEach { CaseTranslator.translate(it, ToolAliases.WEB) }
        val issues = SuiteLinter.lint(suites.map { it.first.name to it.second }, ToolAliases.WEB, defaultChainId = 1L, webSuite = true)
        val unknown = issues.filter { it.rule == "unknown-tool" }
        assertTrue("desktop tool names without a phone alias:\n" + unknown.joinToString("\n"), unknown.isEmpty())
        println("desktop suites: ${suites.size} files, ${cases.size} cases; lint " +
            issues.groupingBy { "${it.level}:${it.rule}" }.eachCount().toSortedMap())
        val notRunnable = issues.filter { it.rule == "not-runnable" }
        println("not runnable on the phone: ${notRunnable.size}")
        notRunnable.take(10).forEach { println("  $it") }
    }

    @Test fun sharedSuiteRejectsUnmappedAssertionFields() {
        val text = """{"testCases":[{"id":"DRIFT","name":"drift","input":"x","toolExpectations":{"maxTotalCall":0}}]}"""
        val error = assertThrows(IllegalArgumentException::class.java) { SuiteLoader.parseWeb(text, "fixture") }
        assertTrue(error.message.orEmpty().contains("fixture/DRIFT"))
        assertTrue(error.message.orEmpty().contains("maxTotalCall"))
    }
}
