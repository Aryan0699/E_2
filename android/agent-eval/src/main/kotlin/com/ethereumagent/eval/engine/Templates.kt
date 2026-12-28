package com.ethereumagent.eval.engine

import com.ethereumagent.eval.model.EvalJson
import com.ethereumagent.eval.model.TestCase

/**
 * Desktop template variables, filled per repetition once the fresh wallet exists:
 * `{{wallet}}` → the repetition's wallet address, `{{chainId}}` → the case chain.
 */
object Templates {
    fun text(value: String, wallet: String, chainId: Long): String =
        value.replace("{{wallet}}", wallet).replace("{{chainId}}", chainId.toString())

    fun case(case: TestCase, wallet: String, chainId: Long): TestCase {
        val json = EvalJson.encodeToString(TestCase.serializer(), case)
        if ("{{" !in json) return case
        return EvalJson.decodeFromString(TestCase.serializer(), text(json, wallet, chainId))
    }
}
