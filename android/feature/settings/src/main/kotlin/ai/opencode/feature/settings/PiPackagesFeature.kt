package ai.opencode.feature.settings

import ai.opencode.core.dependencies.dependency
import ai.opencode.core.store.Effect
import ai.opencode.core.store.Reduced
import ai.opencode.core.store.Reducer
import ai.opencode.core.store.cancellable
import ai.opencode.server.OpenCodeClient
import ai.opencode.server.OpenCodeClientError
import ai.opencode.server.OpenCodeServer
import ai.opencode.server.model.PiCatalogPackage
import ai.opencode.server.model.PiInstalledPackage
import kotlinx.coroutines.delay

/**
 * Settings › Packages: the Pi packages installed on the bridge host, and the gallery
 * (pi.dev/packages, read from npm by the bridge) to install more. A package runs third-party
 * code on the host, so installing always passes through [State.pendingInstall] — the view shows
 * the source and the warning, and only [Action.InstallConfirmed] reaches the client.
 * SettingsFeature drops this state when the pages leave, which cancels its effects.
 */
class PiPackagesFeature : Reducer<PiPackagesFeature.State, PiPackagesFeature.Action> {
    /** An install waiting for the person's explicit confirmation. */
    data class PendingInstall(val name: String, val source: String)

    data class State(
        val server: OpenCodeServer,
        /** Null until the first load lands; empty means none installed. */
        val installed: List<PiInstalledPackage>? = null,
        val isLoadingInstalled: Boolean = false,
        val installedError: String? = null,
        /** Null until the first catalog load lands. */
        val catalog: List<PiCatalogPackage>? = null,
        val isLoadingCatalog: Boolean = false,
        val catalogError: String? = null,
        val query: String = "",
        /** The source being installed or removed right now, if any. */
        val busySource: String? = null,
        val pendingInstall: PendingInstall? = null,
        val pendingRemove: PiInstalledPackage? = null,
        val manualSource: String = "",
        /** The bridge's word on the last install/remove, success or failure. */
        val notice: String? = null,
        val noticeIsError: Boolean = false,
    ) {
        val installedSources: Set<String> get() = installed.orEmpty().map { it.source }.toSet()
    }

    sealed interface Action {
        data object Task : Action
        data object RefreshPulled : Action
        data class InstalledLoaded(val packages: List<PiInstalledPackage>) : Action
        data class InstalledFailed(val message: String) : Action
        data class CatalogLoaded(val query: String, val packages: List<PiCatalogPackage>) : Action
        data class CatalogFailed(val query: String, val message: String) : Action
        data class QueryChanged(val query: String) : Action
        data class ManualSourceChanged(val source: String) : Action
        /** Asks to install; only arms the confirmation, never installs by itself. */
        data class InstallTapped(val name: String, val source: String) : Action
        data object ManualInstallTapped : Action
        data object InstallConfirmed : Action
        data object InstallDismissed : Action
        data class RemoveTapped(val pkg: PiInstalledPackage) : Action
        data object RemoveConfirmed : Action
        data object RemoveDismissed : Action
        data class ChangeFinished(val source: String, val error: String?, val output: String = "") : Action
        data object NoticeDismissed : Action
    }

    private enum class CancelID { Installed, Catalog, Change }

    override fun reduce(state: State, action: Action): Reduced<State, Action> = when (action) {
        Action.Task -> loadAll(state)
        Action.RefreshPulled -> loadAll(state)

        is Action.InstalledLoaded ->
            Reduced(state.copy(isLoadingInstalled = false, installedError = null, installed = action.packages))
        is Action.InstalledFailed ->
            Reduced(state.copy(isLoadingInstalled = false, installedError = action.message))

        is Action.CatalogLoaded ->
            if (action.query != state.query.trim()) Reduced(state)
            else Reduced(state.copy(isLoadingCatalog = false, catalogError = null, catalog = action.packages))
        is Action.CatalogFailed ->
            if (action.query != state.query.trim()) Reduced(state)
            else Reduced(state.copy(isLoadingCatalog = false, catalogError = action.message))

        is Action.QueryChanged -> {
            val next = state.copy(query = action.query, isLoadingCatalog = true)
            Reduced(next, loadCatalog(next, debounce = true))
        }

        is Action.ManualSourceChanged -> Reduced(state.copy(manualSource = action.source))

        is Action.InstallTapped ->
            if (state.busySource != null) Reduced(state)
            else Reduced(state.copy(pendingInstall = PendingInstall(action.name, action.source), notice = null))

        Action.ManualInstallTapped -> {
            val source = state.manualSource.trim()
            if (source.isEmpty() || state.busySource != null) Reduced(state)
            else Reduced(state.copy(pendingInstall = PendingInstall(source, source), notice = null))
        }

        Action.InstallConfirmed -> {
            val pending = state.pendingInstall
            if (pending == null || state.busySource != null) {
                Reduced(state)
            } else {
                val next = state.copy(pendingInstall = null, busySource = pending.source, notice = null)
                Reduced(next, change(next, pending.source, install = true))
            }
        }

        Action.InstallDismissed -> Reduced(state.copy(pendingInstall = null))

        is Action.RemoveTapped ->
            if (state.busySource != null) Reduced(state)
            else Reduced(state.copy(pendingRemove = action.pkg, notice = null))

        Action.RemoveConfirmed -> {
            val pkg = state.pendingRemove
            if (pkg == null || state.busySource != null) {
                Reduced(state)
            } else {
                val next = state.copy(pendingRemove = null, busySource = pkg.source, notice = null)
                Reduced(next, change(next, pkg.source, install = false))
            }
        }

        Action.RemoveDismissed -> Reduced(state.copy(pendingRemove = null))

        is Action.ChangeFinished -> {
            val next = state.copy(
                busySource = null,
                manualSource = if (action.error == null) "" else state.manualSource,
                notice = action.error ?: action.output.trim().ifEmpty { null }?.take(300),
                noticeIsError = action.error != null,
            )
            // The installed list is the truth after a change; reload it either way.
            Reduced(next.copy(isLoadingInstalled = true), loadInstalled(next))
        }

        Action.NoticeDismissed -> Reduced(state.copy(notice = null, noticeIsError = false))
    }

    private fun loadAll(state: State): Reduced<State, Action> {
        val next = state.copy(isLoadingInstalled = true, isLoadingCatalog = true)
        return Reduced(next, Effect.merge(loadInstalled(next), loadCatalog(next, debounce = false)))
    }

    private fun loadInstalled(state: State): Effect<Action> {
        val server = state.server
        return Effect.run<Action> { send ->
            try {
                send(Action.InstalledLoaded(dependency(OpenCodeClient).piPackages(server)))
            } catch (error: OpenCodeClientError) {
                send(Action.InstalledFailed(error.message))
            }
        }.cancellable(CancelID.Installed, cancelInFlight = true)
    }

    private fun loadCatalog(state: State, debounce: Boolean): Effect<Action> {
        val server = state.server
        val query = state.query.trim()
        return Effect.run<Action> { send ->
            if (debounce) delay(400)
            try {
                send(Action.CatalogLoaded(query, dependency(OpenCodeClient).piPackageCatalog(server, query)))
            } catch (error: OpenCodeClientError) {
                send(Action.CatalogFailed(query, error.message))
            }
        }.cancellable(CancelID.Catalog, cancelInFlight = true)
    }

    private fun change(state: State, source: String, install: Boolean): Effect<Action> {
        val server = state.server
        return Effect.run<Action> { send ->
            try {
                val client = dependency(OpenCodeClient)
                val result = if (install) client.installPiPackage(server, source) else client.removePiPackage(server, source)
                send(Action.ChangeFinished(source, error = null, output = result.output))
            } catch (error: OpenCodeClientError) {
                send(Action.ChangeFinished(source, error = error.message))
            }
        }.cancellable(CancelID.Change, cancelInFlight = false)
    }
}
