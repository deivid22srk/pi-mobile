package ai.opencode.feature.settings

import ai.opencode.core.R as CoreR
import ai.opencode.core.store.StoreOf
import ai.opencode.core.store.collectState
import ai.opencode.core.store.scope
import ai.opencode.core.ui.OpenCodeAlertDialog
import ai.opencode.core.ui.OpenCodeContentUnavailable
import ai.opencode.core.ui.OpenCodeSearchField
import ai.opencode.core.ui.OpenCodeTextField
import ai.opencode.core.ui.OpenCodeTheme
import ai.opencode.core.ui.SFSymbol
import ai.opencode.server.model.PiCatalogPackage
import ai.opencode.server.model.PiInstalledPackage
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private typealias PiPackagesStore = StoreOf<PiPackagesFeature.State?, PiPackagesFeature.Action>

@Composable
private fun rememberPiPackagesStore(store: SettingsStore): PiPackagesStore = remember(store) {
    store.scope(
        state = { it.packages },
        action = { action: PiPackagesFeature.Action -> SettingsFeature.Action.Packages(action) },
    )
}

/** Settings › Packages: Pi packages on the bridge host, installed and from the gallery. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PiPackagesSettingsView(store: SettingsStore) {
    val packages = rememberPiPackagesStore(store)
    val stateOrNull by packages.collectState()
    LaunchedEffect(packages) { packages.send(PiPackagesFeature.Action.Task) }
    val send = packages::send

    val installedHeader = stringResource(R.string.settings_packages_installed_header)
    val installedFooter = stringResource(R.string.settings_packages_footer)
    val manualHeader = stringResource(R.string.settings_packages_manual_header)
    val catalogHeader = stringResource(R.string.settings_packages_catalog_header)
    val refresh = rememberPullToRefreshState()
    var pulled by remember { mutableStateOf(false) }
    val isLoading = stateOrNull?.let { it.isLoadingInstalled || it.isLoadingCatalog } == true
    LaunchedEffect(isLoading) { if (!isLoading) pulled = false }

    Box(
        Modifier.pullToRefresh(
            isRefreshing = pulled && isLoading,
            state = refresh,
            enabled = stateOrNull != null,
            onRefresh = {
                pulled = true
                send(PiPackagesFeature.Action.RefreshPulled)
            },
        ),
    ) {
        SettingsPageScaffold(title = stringResource(R.string.settings_packages_title), store = store) {
            val state = stateOrNull ?: return@SettingsPageScaffold

            state.notice?.let { notice ->
                settingsSection(key = "notice") {
                    SettingsRowFrame(onClick = { send(PiPackagesFeature.Action.NoticeDismissed) }) {
                        Text(
                            notice,
                            style = SettingsText.summary,
                            color = if (state.noticeIsError) {
                                OpenCodeTheme.colors.destructive
                            } else {
                                OpenCodeTheme.colors.secondaryText
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            state.busySource?.let { busy ->
                settingsSection(key = "busy") {
                    SettingsRowFrame {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Spacer(Modifier.width(12.dp))
                        Text(
                            stringResource(R.string.settings_packages_busy, busy),
                            style = SettingsText.title,
                            color = OpenCodeTheme.colors.secondaryText,
                        )
                    }
                }
            }

            settingsSection(
                key = "installed",
                header = installedHeader,
                footer = footerText(installedFooter),
            ) {
                if (state.installed != null && state.installedError != null) {
                    SettingsRowFrame(onClick = { send(PiPackagesFeature.Action.RefreshPulled) }) {
                        Text(
                            state.installedError,
                            style = SettingsText.summary,
                            color = OpenCodeTheme.colors.destructive,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    SettingsDivider(inset = true)
                }
                when {
                    state.installed == null && state.installedError != null -> OpenCodeContentUnavailable(
                        symbol = SFSymbol.ExclamationmarkTriangle,
                        title = stringResource(R.string.settings_packages_load_failed_title),
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                        description = state.installedError,
                        action = stringResource(CoreR.string.common_try_again),
                        onAction = { send(PiPackagesFeature.Action.RefreshPulled) },
                    )
                    state.installed == null -> LoadingPackagesRow()
                    state.installed.isEmpty() -> SettingsRowFrame {
                        Text(
                            stringResource(R.string.settings_packages_installed_none),
                            style = SettingsText.title,
                            color = OpenCodeTheme.colors.secondaryText,
                        )
                    }
                    else -> state.installed.forEachIndexed { index, pkg ->
                        if (index > 0) SettingsDivider(inset = true)
                        InstalledPackageRow(pkg, enabled = state.busySource == null) {
                            send(PiPackagesFeature.Action.RemoveTapped(pkg))
                        }
                    }
                }
            }

            settingsSection(key = "manual", header = manualHeader) {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
                    OpenCodeTextField(
                        value = state.manualSource,
                        onValueChange = { send(PiPackagesFeature.Action.ManualSourceChanged(it)) },
                        placeholder = stringResource(R.string.settings_packages_manual_placeholder),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        stringResource(R.string.settings_packages_manual_footer),
                        style = SettingsText.summary,
                        color = OpenCodeTheme.colors.secondaryText,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
                SettingsDivider(inset = true)
                SettingsButtonRow(
                    stringResource(R.string.settings_packages_install),
                    onClick = { send(PiPackagesFeature.Action.ManualInstallTapped) },
                    symbol = SFSymbol.Plus,
                    enabled = state.manualSource.isNotBlank() && state.busySource == null,
                )
            }

            settingsSection(key = "catalog", header = catalogHeader) {
                Box(Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
                    OpenCodeSearchField(
                        value = state.query,
                        onValueChange = { send(PiPackagesFeature.Action.QueryChanged(it)) },
                        placeholder = stringResource(R.string.settings_packages_search_placeholder),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                when {
                    state.catalog == null && state.catalogError != null -> OpenCodeContentUnavailable(
                        symbol = SFSymbol.ExclamationmarkTriangle,
                        title = stringResource(R.string.settings_packages_catalog_failed_title),
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                        description = state.catalogError,
                        action = stringResource(CoreR.string.common_try_again),
                        onAction = { send(PiPackagesFeature.Action.RefreshPulled) },
                    )
                    state.catalog == null -> LoadingPackagesRow()
                    state.catalog.isEmpty() -> SettingsRowFrame {
                        Text(
                            stringResource(R.string.settings_packages_catalog_none),
                            style = SettingsText.title,
                            color = OpenCodeTheme.colors.secondaryText,
                        )
                    }
                    else -> state.catalog.forEachIndexed { index, pkg ->
                        if (index > 0) SettingsDivider(inset = true)
                        CatalogPackageRow(
                            pkg = pkg,
                            isInstalled = pkg.source in state.installedSources,
                            enabled = state.busySource == null,
                            onInstall = { send(PiPackagesFeature.Action.InstallTapped(pkg.name, pkg.source)) },
                        )
                    }
                }
            }
        }
        PullToRefreshDefaults.Indicator(
            state = refresh,
            isRefreshing = pulled && isLoading,
            modifier = Modifier.align(Alignment.TopCenter),
        )
    }

    stateOrNull?.pendingInstall?.let { pending ->
        OpenCodeAlertDialog(
            onDismissRequest = { send(PiPackagesFeature.Action.InstallDismissed) },
            title = { Text(stringResource(R.string.settings_packages_confirm_install_title, pending.name)) },
            text = { Text(stringResource(R.string.settings_packages_confirm_install_message, pending.source)) },
            confirmButton = {
                TextButton(onClick = { send(PiPackagesFeature.Action.InstallConfirmed) }) {
                    Text(stringResource(R.string.settings_packages_install))
                }
            },
            dismissButton = {
                TextButton(onClick = { send(PiPackagesFeature.Action.InstallDismissed) }) {
                    Text(stringResource(CoreR.string.common_cancel))
                }
            },
        )
    }
    stateOrNull?.pendingRemove?.let { pkg ->
        OpenCodeAlertDialog(
            onDismissRequest = { send(PiPackagesFeature.Action.RemoveDismissed) },
            title = { Text(stringResource(R.string.settings_packages_confirm_remove_title, pkg.name)) },
            text = { Text(stringResource(R.string.settings_packages_confirm_remove_message, pkg.source)) },
            confirmButton = {
                TextButton(onClick = { send(PiPackagesFeature.Action.RemoveConfirmed) }) {
                    Text(stringResource(CoreR.string.common_remove), color = OpenCodeTheme.colors.destructive)
                }
            },
            dismissButton = {
                TextButton(onClick = { send(PiPackagesFeature.Action.RemoveDismissed) }) {
                    Text(stringResource(CoreR.string.common_cancel))
                }
            },
        )
    }
}

@Composable
private fun LoadingPackagesRow() {
    Box(Modifier.fillMaxWidth().heightIn(min = 96.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator()
    }
}

@Composable
private fun InstalledPackageRow(pkg: PiInstalledPackage, enabled: Boolean, onRemove: () -> Unit) {
    SettingsRowFrame {
        SettingsRowText(title = pkg.name, summary = pkg.source, modifier = Modifier.weight(1f))
        TextButton(onClick = onRemove, enabled = enabled) {
            Text(stringResource(CoreR.string.common_remove), color = OpenCodeTheme.colors.destructive)
        }
    }
}

@Composable
private fun CatalogPackageRow(pkg: PiCatalogPackage, isInstalled: Boolean, enabled: Boolean, onInstall: () -> Unit) {
    SettingsRowFrame {
        Column(Modifier.weight(1f)) {
            Text(pkg.name, style = SettingsText.title.copy(fontWeight = FontWeight.Medium), color = OpenCodeTheme.colors.text)
            pkg.description?.let { description ->
                Text(
                    description,
                    style = SettingsText.summary,
                    color = OpenCodeTheme.colors.secondaryText,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
            pkg.version?.let { version ->
                Text(
                    stringResource(R.string.settings_packages_version, version),
                    style = SettingsText.summary,
                    color = OpenCodeTheme.colors.secondaryText,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        if (isInstalled) {
            SettingsBadge(stringResource(R.string.settings_packages_installed_badge))
        } else {
            TextButton(onClick = onInstall, enabled = enabled) {
                Text(stringResource(R.string.settings_packages_install))
            }
        }
    }
}
