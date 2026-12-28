package com.ethereumagent.agent.testclient.eval

import android.os.Bundle

/**
 * Instrumentation arguments (`adb shell am instrument -e <name> <value>`, or
 * `-Pandroid.testInstrumentationRunnerArguments.<name>=<value>` with Gradle):
 *
 *   suite        one suite name, a,b,c, or all (default: smoke)
 *   suiteSource  android for the existing port, web for the shared suites, phone for the phone suites
 *                (phone-eval-suites: assertions derived from the phone client, see agent-eval/PHONE_SUITES.md) (default: android)
 *   cases        comma-separated case ids (or suite/ID) to run (default: every case of the selected suites)
 *   repetitions  overrides the suite's and every case's repetitions
 *   label        free text stored in the run metadata and summary (e.g. a prompt or model change)
 *   model        overrides BuildConfig.LLM_MODEL for this run
 *   chainId      fallback chain (Android port: Sepolia, shared web suites: Ethereum mainnet)
 *   perf         0 disables the system-overhead monitor (default: on)
 *   perfIntervalMs  RAM/CPU sampling period in ms (default 1000)
 */
data class EvalArgs(
    val suite: String = "smoke",
    val cases: Set<String> = emptySet(),
    val repetitions: Int? = null,
    val label: String? = null,
    val model: String? = null,
    val chainId: Long = 11_155_111L,
    val perf: Boolean = true,
    val perfIntervalMs: Long = 1000,
    val suiteSource: String = "android",
) {
    companion object {
        fun from(bundle: Bundle): EvalArgs {
            fun arg(name: String) = bundle.getString(name)?.trim()?.takeIf { it.isNotEmpty() }
            val source = arg("suiteSource") ?: "android"
            require(source in setOf("android", "web", "phone")) { "suiteSource must be android, web or phone" }
            return EvalArgs(
                suite = arg("suite")?.removeSuffix(".json") ?: "smoke",
                cases = arg("cases")?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }?.toSet().orEmpty(),
                repetitions = arg("repetitions")?.toIntOrNull()?.takeIf { it > 0 },
                label = arg("label"),
                model = arg("model"),
                chainId = arg("chainId")?.toLongOrNull() ?: if (source == "web") 1L else 11_155_111L,
                perf = arg("perf")?.lowercase() !in setOf("0", "false", "off", "no"),
                perfIntervalMs = arg("perfIntervalMs")?.toLongOrNull()?.coerceIn(200, 60_000) ?: 1000,
                suiteSource = source,
            )
        }
    }
}
