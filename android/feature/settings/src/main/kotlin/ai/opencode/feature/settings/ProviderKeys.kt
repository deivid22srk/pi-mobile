package ai.opencode.feature.settings

/** Several API keys for one custom provider, with automatic failover on the bridge. */
internal object ProviderKeys {
    const val MAX_KEYS = 10

    /** The bridge reads one key per line in the connect key field. */
    fun join(keys: List<String>): String =
        keys.map { it.trim() }.filter { it.isNotEmpty() }.distinct().joinToString("\n")

    fun canSubmit(keys: List<String>): Boolean = join(keys).isNotEmpty()

    fun canAdd(keys: List<String>): Boolean = keys.size < MAX_KEYS
}
