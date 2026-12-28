package com.ethereumagent.firewall.pii.onnx

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File

internal object GraviteeLabelMap {
    fun fromFile(config: File): Map<Int, String> = parse(config.readText())

    fun parse(configJson: String): Map<Int, String> {
        val id2label = Json.parseToJsonElement(configJson).jsonObject["id2label"]
            ?.jsonObject
            ?: error("MODEL_CONFIG_MISSING_ID2LABEL")
        val labels = id2label.mapKeys { (id, _) ->
            id.toIntOrNull() ?: error("MODEL_CONFIG_INVALID_LABEL_ID_$id")
        }.mapValues { (_, label) -> label.jsonPrimitive.content }
        check(labels.isNotEmpty() && labels[0] == "O") { "MODEL_CONFIG_INVALID_ID2LABEL" }
        return labels
    }
}
