package com.ethereumagent.firewall.pii.onnx

import org.junit.Assert.assertEquals
import org.junit.Test

class GraviteeLabelMapTest {
    @Test fun `reads alternating bio labels from model config without reordering`() {
        val labels = GraviteeLabelMap.parse(
            """{"id2label":{"0":"O","9":"B-EMAIL_ADDRESS","10":"I-EMAIL_ADDRESS","17":"B-IMEI","18":"I-IMEI","33":"B-PHONE_NUMBER","34":"I-PHONE_NUMBER"}}""",
        )

        assertEquals("B-EMAIL_ADDRESS", labels[9])
        assertEquals("I-EMAIL_ADDRESS", labels[10])
        assertEquals("B-IMEI", labels[17])
        assertEquals("I-IMEI", labels[18])
        assertEquals("B-PHONE_NUMBER", labels[33])
        assertEquals("I-PHONE_NUMBER", labels[34])
    }
}
