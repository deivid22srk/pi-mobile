package ai.opencode.server.model

/** A Pi package declared in the bridge host's personal settings (`GET /api/pi/packages`). */
data class PiInstalledPackage(
    /** The source Pi installs from: `npm:<name>`, `git:<host>/<repo>`, an https git URL, or a local path. */
    val source: String,
    /** Display name derived from [source] by the bridge. */
    val name: String,
)

/** One entry of the Pi package gallery as the bridge reads it from npm (`GET /api/pi/packages/catalog`). */
data class PiCatalogPackage(
    val name: String,
    /** Ready to install: `npm:<name>`. */
    val source: String,
    val version: String? = null,
    val description: String? = null,
    /** The package's npm page, when the registry gave one. */
    val url: String? = null,
)

/** What `pi install`/`pi remove` printed on the bridge host, truncated by the bridge. */
data class PiPackageResult(
    val source: String,
    val output: String,
)
