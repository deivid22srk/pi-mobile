package ai.opencode.server.live

import ai.opencode.server.OpenCodeServer
import ai.opencode.server.model.PiCatalogPackage
import ai.opencode.server.model.PiInstalledPackage
import ai.opencode.server.model.PiPackageResult
import ai.opencode.server.retry.RequestIdempotency
import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.seconds

// Pi packages on the bridge host (`/api/pi/packages*`): installed declarations, the npm gallery
// (keyword `pi-package`, as pi.dev/packages lists), and install/remove running `pi` on the host.
// Installing third-party code is never retried automatically: Unsafe, long timeouts.

@Serializable
private data class PiInstalledPackagesPayload(val packages: List<Item> = emptyList()) {
    @Serializable
    data class Item(val source: String, val name: String)
}

@Serializable
private data class PiCatalogPayload(val packages: List<Item> = emptyList()) {
    @Serializable
    data class Item(
        val name: String,
        val source: String,
        val version: String? = null,
        val description: String? = null,
        val url: String? = null,
    )
}

@Serializable
private data class PiPackageSourceBody(val source: String)

@Serializable
private data class PiPackageResultPayload(val source: String, val output: String = "")

internal suspend fun requestPiPackages(server: OpenCodeServer): List<PiInstalledPackage> {
    val payload = request<DataPayload<PiInstalledPackagesPayload>>("/api/pi/packages", timeout = 20.seconds, server = server)
    return payload.data.packages.map { PiInstalledPackage(source = it.source, name = it.name) }
}

internal suspend fun requestPiPackageCatalog(server: OpenCodeServer, query: String): List<PiCatalogPackage> {
    val payload = request<DataPayload<PiCatalogPayload>>(
        "/api/pi/packages/catalog",
        query = if (query.isBlank()) emptyList() else listOf("q" to query),
        timeout = 20.seconds,
        server = server,
    )
    return payload.data.packages.map {
        PiCatalogPackage(name = it.name, source = it.source, version = it.version, description = it.description, url = it.url)
    }
}

internal suspend fun requestInstallPiPackage(server: OpenCodeServer, source: String): PiPackageResult {
    val payload = request<DataPayload<PiPackageResultPayload>>(
        "/api/pi/packages",
        method = "POST",
        body = encodedBody(PiPackageSourceBody(source)),
        timeout = 200.seconds,
        idempotency = RequestIdempotency.Unsafe,
        server = server,
    )
    OpenCodeReadCache.shared.forgetModelCatalogs(server.persistenceID)
    return PiPackageResult(source = payload.data.source, output = payload.data.output)
}

internal suspend fun requestRemovePiPackage(server: OpenCodeServer, source: String): PiPackageResult {
    val payload = request<DataPayload<PiPackageResultPayload>>(
        "/api/pi/packages",
        method = "DELETE",
        body = encodedBody(PiPackageSourceBody(source)),
        timeout = 90.seconds,
        idempotency = RequestIdempotency.Unsafe,
        server = server,
    )
    OpenCodeReadCache.shared.forgetModelCatalogs(server.persistenceID)
    return PiPackageResult(source = payload.data.source, output = payload.data.output)
}
