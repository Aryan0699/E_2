package com.ethereumagent.tools.core

import kotlinx.serialization.json.*

/** App-host review payload. Contains addresses and values and must stay out of the agent context. */
fun ExecutionPlan.reviewJson(): JsonObject {
    val retained = steps.associate { step -> step.stepIndex to buildJsonObject {
        put("stepIndex", step.stepIndex)
        put("to", step.to)
        put("valueWei", step.value)
        put("status", "passed")
        put("estimatedGasWei", step.estimatedGasCost)
    } }
    val skipped = skippedSteps.associate { (step, decision) -> step.stepIndex to buildJsonObject {
        put("stepIndex", step.stepIndex)
        put("to", step.to)
        put("valueWei", step.value)
        put("status", decision.status)
        decision.stage?.let { put("stage", it) }
        decision.reasonCode?.let { put("reasonCode", it) }
    } }
    return buildJsonObject {
        put("chainId", chainId)
        put("from", from)
        put("blockNumber", blockNumber)
        put("steps", JsonArray((retained + skipped).toSortedMap().values.toList()))
    }
}
