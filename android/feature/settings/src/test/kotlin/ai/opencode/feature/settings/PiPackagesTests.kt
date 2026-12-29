package ai.opencode.feature.settings

import ai.opencode.core.store.TestStore
import ai.opencode.core.testing.TestIsolationRule
import ai.opencode.feature.settings.PiPackagesFeature.Action
import ai.opencode.feature.settings.PiPackagesFeature.PendingInstall
import ai.opencode.feature.settings.PiPackagesFeature.State
import ai.opencode.server.OpenCodeClient
import ai.opencode.server.OpenCodeServer
import ai.opencode.server.model.PiCatalogPackage
import ai.opencode.server.model.PiInstalledPackage
import ai.opencode.server.model.PiPackageResult
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Settings › Packages: loads, and installs only after the explicit confirmation. */
class PiPackagesTests {
    @get:Rule val isolation = TestIsolationRule()

    private val server = OpenCodeServer(url = "http://localhost:9", username = "", password = "")
    private val subagents = PiCatalogPackage(
        name = "pi-subagents",
        source = "npm:pi-subagents",
        version = "1.0.0",
        description = "Subagents for Pi",
    )

    @Test fun installWaitsForConfirmationThenReloadsInstalled() = runTest {
        val installed = Locked(listOf<PiInstalledPackage>())
        val installCalls = Locked(listOf<String>())
        val store = TestStore(State(server), PiPackagesFeature(), this) {
            this[OpenCodeClient] = OpenCodeClient.testValue.copy(
                piPackages = { installed.value },
                piPackageCatalog = { _, _ -> listOf(subagents) },
                installPiPackage = { _, source ->
                    installCalls.update { it + source }
                    installed.update { it + PiInstalledPackage(source, "pi-subagents") }
                    PiPackageResult(source, "installed")
                },
            )
        }

        store.send(Action.Task) { it.copy(isLoadingInstalled = true, isLoadingCatalog = true) }
        store.receive(Action.InstalledLoaded(emptyList())) { it.copy(isLoadingInstalled = false, installed = emptyList()) }
        store.receive(Action.CatalogLoaded("", listOf(subagents))) {
            it.copy(isLoadingCatalog = false, catalog = listOf(subagents))
        }

        // Tapping Install only arms the confirmation; nothing reaches the bridge yet.
        store.send(Action.InstallTapped(subagents.name, subagents.source)) {
            it.copy(pendingInstall = PendingInstall(subagents.name, subagents.source))
        }
        assertEquals(emptyList<String>(), installCalls.value)

        store.send(Action.InstallDismissed) { it.copy(pendingInstall = null) }
        assertEquals(emptyList<String>(), installCalls.value)

        store.send(Action.InstallTapped(subagents.name, subagents.source)) {
            it.copy(pendingInstall = PendingInstall(subagents.name, subagents.source))
        }
        store.send(Action.InstallConfirmed) { it.copy(pendingInstall = null, busySource = subagents.source) }
        store.receive(Action.ChangeFinished(subagents.source, error = null, output = "installed")) {
            it.copy(busySource = null, notice = "installed", isLoadingInstalled = true)
        }
        store.receive(Action.InstalledLoaded(listOf(PiInstalledPackage(subagents.source, "pi-subagents")))) {
            it.copy(isLoadingInstalled = false, installed = listOf(PiInstalledPackage(subagents.source, "pi-subagents")))
        }
        assertEquals(listOf(subagents.source), installCalls.value)
        store.finish()
    }

    @Test fun staleCatalogAnswerIsIgnored() = runTest {
        val store = TestStore(State(server, query = "web"), PiPackagesFeature(), this) {
            this[OpenCodeClient] = OpenCodeClient.testValue
        }
        store.send(Action.CatalogLoaded("", listOf(subagents)))
        store.send(Action.CatalogLoaded("web", listOf(subagents))) {
            it.copy(catalog = listOf(subagents))
        }
        store.finish()
    }
}
