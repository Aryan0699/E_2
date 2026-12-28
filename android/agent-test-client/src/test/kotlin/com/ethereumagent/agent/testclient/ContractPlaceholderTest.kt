package com.ethereumagent.agent.testclient

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ContractPlaceholderTest {
    @Test fun acceptsVaultTokensWithOrWithoutAngleBrackets() {
        assertEquals("<Placeholder_public_address_4>", contractPlaceholder("<Placeholder_public_address_4>"))
        assertEquals("<Placeholder_val_1>", contractPlaceholder("Placeholder_val_1"))
        assertNull(contractPlaceholder("Placeholder_unknown"))
        assertNull(contractPlaceholder("Pay <Placeholder_val_1>"))
    }
}
