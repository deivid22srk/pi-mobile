package ai.opencode.app

import ai.opencode.core.ui.OpenCodeAlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.FileProvider
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Atualização no app: a versão exibida é fixa (0.0.1), então "novo" é o
 * commit da GitHub Release v0.0.1 diferir do BUILD_SHA deste APK. Baixa o
 * asset da variante (debug/release) e da ABI do aparelho e abre o
 * instalador do sistema. Falha de rede/asset nunca derruba o app.
 */
object AppUpdateLogic {
    data class Asset(val name: String, val downloadUrl: String)
    data class Release(val commit: String, val versionCode: Int?, val assets: List<Asset>)

    private val commitPattern = Regex("""commit:\s*([0-9a-fA-F]{7,40})""")
    private val versionCodePattern = Regex("""versionCode:\s*(\d+)""")
    private val assetPattern = Regex(
        """"name"\s*:\s*"([^"]+\.apk)"(?:(?!"name"\s*:).)*?"browser_download_url"\s*:\s*"([^"]+)"""",
        RegexOption.DOT_MATCHES_ALL,
    )

    /** Parse mínimo do JSON da release (body escapado + assets). */
    fun parseRelease(json: String): Release? {
        val commit = commitPattern.find(json)?.groupValues?.get(1)?.lowercase() ?: return null
        val assets = assetPattern.findAll(json)
            .map { Asset(it.groupValues[1], it.groupValues[2].replace("\\/", "/")) }
            .toList()
        val versionCode = versionCodePattern.find(json)?.groupValues?.get(1)?.toIntOrNull()
        return Release(commit, versionCode, assets)
    }

    /**
     * Novo = commit remoto difere do build atual (prefixo curto conta) E
     * versionCode remoto maior (sem isso, build de PR/dispatch mais novo
     * que a release receberia "update" p/ trás, que o instalador recusa).
     */
    fun isUpdateAvailable(buildSha: String, buildVersionCode: Int, release: Release): Boolean {
        if (buildSha == "dev" || buildSha.isBlank()) return false
        if (release.versionCode == null || release.versionCode <= buildVersionCode) return false
        val current = buildSha.lowercase()
        return !release.commit.startsWith(current) && !current.startsWith(release.commit)
    }

    /**
     * Asset da variante e da primeira ABI suportada que exista
     * (arm64-v8a preferida via ordem de SUPPORTED_ABIS; fallback v7a).
     */
    fun chooseAsset(assets: List<Asset>, debug: Boolean, supportedAbis: List<String>, commit: String): Asset? {
        val variant = if (debug) "debug" else "release"
        for (abi in supportedAbis) {
            // Só asset do commit anunciado: asset velho coexistindo na
            // release nunca é baixado (evita loop de update).
            val hit = assets.firstOrNull {
                it.name.contains("-$variant-$abi-") &&
                    it.name.endsWith("-${commit.take(7)}.apk")
            }
            if (hit != null) return hit
        }
        return null
    }
}

private sealed interface UpdateState {
    data object Hidden : UpdateState
    data class Available(val release: AppUpdateLogic.Release) : UpdateState
    data class Downloading(val percent: Int) : UpdateState
    data class Failed(val release: AppUpdateLogic.Release, val message: String) : UpdateState
}

/** Uma verificação por processo, sem bloquear a UI. */
private object UpdateCheckOnce {
    @Volatile var done = false
}

@Composable
fun AppUpdateDialogHost() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<UpdateState>(UpdateState.Hidden) }

    LaunchedEffect(Unit) {
        if (UpdateCheckOnce.done) return@LaunchedEffect
        UpdateCheckOnce.done = true
        val release = withContext(Dispatchers.IO) { fetchRelease() } ?: return@LaunchedEffect
        if (AppUpdateLogic.isUpdateAvailable(BuildConfig.BUILD_SHA, BuildConfig.VERSION_CODE, release)) {
            state = UpdateState.Available(release)
        }
    }

    when (val current = state) {
        UpdateState.Hidden -> Unit
        is UpdateState.Available -> {
            val asset = AppUpdateLogic.chooseAsset(
                current.release.assets,
                debug = BuildConfig.DEBUG,
                supportedAbis = Build.SUPPORTED_ABIS.toList(),
                commit = current.release.commit,
            )
            OpenCodeAlertDialog(
                onDismissRequest = { state = UpdateState.Hidden },
                title = { Text(stringResource(R.string.app_update_title)) },
                text = {
                    Text(
                        if (asset == null) {
                            stringResource(
                                R.string.app_update_no_asset,
                                Build.SUPPORTED_ABIS.firstOrNull() ?: "?",
                            )
                        } else {
                            stringResource(R.string.app_update_message, current.release.commit.take(7))
                        },
                    )
                },
                confirmButton = {
                    if (asset != null) {
                        TextButton(onClick = {
                            if (!context.packageManager.canRequestPackageInstalls()) {
                                state = UpdateState.Failed(
                                    current.release,
                                    context.getString(R.string.app_update_install_permission),
                                )
                                runCatching {
                                    context.startActivity(
                                        Intent(
                                            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:${context.packageName}"),
                                        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                    )
                                }
                                return@TextButton
                            }
                            state = UpdateState.Downloading(0)
                            scope.launch {
                                val result = withContext(Dispatchers.IO) {
                                    downloadApk(context, asset) { percent ->
                                        scope.launch { state = UpdateState.Downloading(percent) }
                                    }
                                }
                                result.fold(
                                    onSuccess = { file ->
                                        state = if (installApk(context, file)) {
                                            UpdateState.Hidden
                                        } else {
                                            UpdateState.Failed(
                                                current.release,
                                                context.getString(
                                                    R.string.app_update_failed,
                                                    "instalador não abriu",
                                                ),
                                            )
                                        }
                                    },
                                    onFailure = { error ->
                                        state = UpdateState.Failed(
                                            current.release,
                                            context.getString(
                                                R.string.app_update_failed,
                                                error.message ?: error.javaClass.simpleName,
                                            ),
                                        )
                                    },
                                )
                            }
                        }) { Text(stringResource(R.string.app_update_confirm)) }
                    }
                },
                dismissButton = {
                    TextButton(onClick = { state = UpdateState.Hidden }) {
                        Text(stringResource(R.string.app_update_later))
                    }
                },
            )
        }
        is UpdateState.Downloading -> OpenCodeAlertDialog(
            onDismissRequest = {},
            title = { Text(stringResource(R.string.app_update_title)) },
            text = {
                Text(stringResource(R.string.app_update_downloading, current.percent))
                LinearProgressIndicator(progress = { current.percent / 100f })
            },
            confirmButton = {},
        )
        is UpdateState.Failed -> OpenCodeAlertDialog(
            onDismissRequest = { state = UpdateState.Hidden },
            title = { Text(stringResource(R.string.app_update_title)) },
            text = { Text(current.message) },
            confirmButton = {
                TextButton(onClick = { state = UpdateState.Available(current.release) }) {
                    Text(stringResource(R.string.app_update_confirm))
                }
            },
            dismissButton = {
                TextButton(onClick = { state = UpdateState.Hidden }) {
                    Text(stringResource(R.string.app_update_later))
                }
            },
        )
    }
}

private fun fetchRelease(): AppUpdateLogic.Release? = runCatching {
    val url = URL(
        "https://api.github.com/repos/${BuildConfig.UPDATE_REPO}/releases/tags/v0.0.1",
    )
    val connection = url.openConnection() as HttpURLConnection
    connection.connectTimeout = 5_000
    connection.readTimeout = 5_000
    connection.setRequestProperty("User-Agent", "PiMobile/${BuildConfig.VERSION_NAME}")
    connection.setRequestProperty("Accept", "application/vnd.github+json")
    if (connection.responseCode != 200) return null
    connection.inputStream.bufferedReader().use { AppUpdateLogic.parseRelease(it.readText()) }
}.getOrNull()

private fun downloadApk(
    context: Context,
    asset: AppUpdateLogic.Asset,
    onProgress: (Int) -> Unit,
): Result<File> = runCatching {
    val directory = File(context.cacheDir, "updates").apply { mkdirs() }
    val target = File(directory, File(asset.name).name)
    val connection = URL(asset.downloadUrl).openConnection() as HttpURLConnection
    connection.connectTimeout = 15_000
    connection.readTimeout = 60_000
    connection.setRequestProperty("User-Agent", "PiMobile/${BuildConfig.VERSION_NAME}")
    if (connection.responseCode !in 200..299) {
        error("HTTP ${connection.responseCode}")
    }
    val total = connection.contentLengthLong
    connection.inputStream.use { input ->
        target.outputStream().use { output ->
            val buffer = ByteArray(64 * 1024)
            var done = 0L
            var lastPercent = -1
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                output.write(buffer, 0, read)
                done += read
                if (total > 0) {
                    val percent = (done * 100 / total).toInt()
                    if (percent != lastPercent) {
                        lastPercent = percent
                        onProgress(percent)
                    }
                }
            }
        }
    }
    if (total > 0 && target.length() != total) error("download incompleto")
    target
}

private fun installApk(context: Context, file: File): Boolean = runCatching {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(intent)
}.isSuccess
