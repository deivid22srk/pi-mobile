package ai.opencode.feature.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderKeysTests {
    @Test
    fun `join trims drops blanks and duplicates one per line`() {
        assertEquals("k1\nk2", ProviderKeys.join(listOf(" k1 ", "", "k2", "k1", "  ")))
    }

    @Test
    fun `submit needs at least one key`() {
        assertFalse(ProviderKeys.canSubmit(listOf("", " ")))
        assertTrue(ProviderKeys.canSubmit(listOf("", "k1")))
    }

    @Test
    fun `add stops at the bridge limit`() {
        assertTrue(ProviderKeys.canAdd(List(ProviderKeys.MAX_KEYS - 1) { "k$it" }))
        assertFalse(ProviderKeys.canAdd(List(ProviderKeys.MAX_KEYS) { "k$it" }))
    }
}
