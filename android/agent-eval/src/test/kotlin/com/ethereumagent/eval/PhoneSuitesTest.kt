package com.ethereumagent.eval

import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.lint.LintIssue
import com.ethereumagent.eval.lint.SuiteLinter
import com.ethereumagent.eval.model.EvalJson
import com.ethereumagent.eval.model.SuiteLoader
import java.io.File
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * The phone suites (assets/phone-eval-suites) keep every assertion traceable to the phone client:
 * each case names its behaviour class and the rules behind its assertions, each rule is documented
 * in PHONE_SUITES.md with the code it comes from, and nothing the phone runner does not evaluate
 * (reply wording, call budgets) or cannot reproduce (address book, deployments) is asserted.
 */
class PhoneSuitesTest {
    private val dir = File(System.getProperty("eval.phoneSuites") ?: "../agent-test-client/src/androidTest/assets/phone-eval-suites")
    private val rules: Set<String> = EvalJson.parseToJsonElement(File("phone-suites/rules.json").readText()).jsonObject.keys
    private val doc = File("PHONE_SUITES.md").readText()
    private val files get() = dir.listFiles { f -> f.name.endsWith(".json") }.orEmpty().sortedBy { it.name }
    private val statuses = setOf("completed", "waiting", "failed", "blocked")

    @Test fun everySuiteParsesStrictlyAndLintsCleanAgainstPhoneToolsOnly() {
        assumeTrue("phone suites not found at $dir", files.isNotEmpty())
        val suites = files.map { it.nameWithoutExtension to SuiteLoader.parseWeb(it.readText(), it.nameWithoutExtension) }
        val issues = SuiteLinter.lint(suites, ToolAliases(emptyMap()), defaultChainId = 11_155_111L)
        val blocking = issues.filter {
            it.level == LintIssue.Level.ERROR || it.rule in setOf("network-unnamed", "network-mismatch", "token-without-fork", "not-runnable", "description-outcome")
        }
        assertEquals(blocking.joinToString("\n") { "${it.suite}/${it.caseId} ${it.rule}: ${it.message}" }, emptyList<LintIssue>(), blocking)
    }

    @Test fun everyCaseNamesItsClassAndDocumentedRules() {
        assumeTrue(files.isNotEmpty())
        val undocumented = rules.filter { "`$it`" !in doc }
        assertTrue("rules missing from PHONE_SUITES.md: $undocumented", undocumented.isEmpty())
        for (file in files) {
            for (case in EvalJson.parseToJsonElement(file.readText()).jsonObject["testCases"]!!.jsonArray.map { it.jsonObject }) {
                val id = "${file.nameWithoutExtension}/${case["id"]!!.jsonPrimitive.content}"
                val trace = case["phoneAssertions"] as? JsonObject
                assertTrue("$id has no phoneAssertions", trace != null)
                assertTrue("$id has no class", trace!!["class"]?.jsonPrimitive?.content?.let { "`$it`" in doc } == true)
                val caseRules = (trace["rules"] as JsonArray).map { it.jsonPrimitive.content }
                assertTrue("$id names no rule", caseRules.isNotEmpty())
                assertTrue("$id names unknown rules ${caseRules - rules}", (caseRules - rules).isEmpty())
            }
        }
    }

    @Test fun nothingIsAssertedThatThePhoneRunnerIgnoresOrCannotReproduce() {
        assumeTrue(files.isNotEmpty())
        for (file in files) {
            for (case in SuiteLoader.parseWeb(file.readText(), file.nameWithoutExtension).testCases) {
                val id = "${file.nameWithoutExtension}/${case.id}"
                val outcome = case.outcome
                val allowed = outcome?.statusAnyOf.orEmpty().ifEmpty { listOfNotNull(outcome?.status) }
                assertTrue("$id has no status assertion", allowed.isNotEmpty())
                assertTrue("$id uses an unknown status $allowed", statuses.containsAll(allowed))
                assertTrue("$id asserts reply wording, which the phone runner does not evaluate",
                    outcome!!.responseContains.isEmpty() && outcome.responseNotContains.isEmpty())
                assertTrue("$id asserts maxTotalCalls, which the phone runner does not evaluate", case.toolExpectations?.maxTotalCalls == null)
                assertTrue("$id needs an address book", case.setup?.contacts.isNullOrEmpty())
                assertTrue("$id needs contract deployment", case.setup?.deployContracts == null)
                val forbidden = case.toolExpectations?.forbidden.orEmpty()
                assertTrue("$id both requires and forbids ${case.toolExpectations?.required.orEmpty().intersect(forbidden.toSet())}",
                    case.toolExpectations?.required.orEmpty().none { it in forbidden })
                if ("completed" !in allowed && "blocked" !in allowed) {
                    assertTrue("$id expects no hand-off but allows execute_txn", "execute_txn" in forbidden || case.expectedApplicationState?.transactionProposalCreated == false)
                }
            }
        }
    }
}
