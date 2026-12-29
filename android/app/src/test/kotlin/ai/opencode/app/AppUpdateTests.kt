package ai.opencode.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateTests {
    private val json = """
        {"tag_name":"v0.0.1","name":"Pi Mobile 0.0.1",
         "body":"Pi Mobile 0.0.1\r\n\r\ncommit: abc1234def5678\r\nversionCode: 42\r\ndata: 2026-12-29",
         "assets":[
           {"name":"pi-mobile-0.0.1-debug-arm64-v8a-abc1234.apk","browser_download_url":"https://example.com/d64.apk"},
           {"name":"pi-mobile-0.0.1-debug-armeabi-v7a-abc1234.apk","browser_download_url":"https://example.com/d32.apk"},
           {"name":"pi-mobile-0.0.1-release-arm64-v8a-abc1234.apk","browser_download_url":"https://example.com/r64.apk"},
           {"name":"pi-mobile-0.0.1-release-armeabi-v7a-abc1234.apk","browser_download_url":"https://example.com/r32.apk"}
         ]}
    """.trimIndent()

    @Test fun parseReleaseReadsCommitAndAssets() {
        val release = AppUpdateLogic.parseRelease(json)!!
        assertEquals("abc1234def5678", release.commit)
        assertEquals(4, release.assets.size)
        assertEquals(42, release.versionCode)
    }

    @Test fun parseReleaseWithoutCommitIsNull() {
        assertNull(AppUpdateLogic.parseRelease("""{"assets":[]}"""))
    }

    @Test fun updateOnlyWhenCommitDiffers() {
        val release = AppUpdateLogic.parseRelease(json)!!
        assertTrue(AppUpdateLogic.isUpdateAvailable("9999999", 41, release))
        assertFalse(AppUpdateLogic.isUpdateAvailable("abc1234", 41, release))
        assertFalse(AppUpdateLogic.isUpdateAvailable("dev", 41, release))
        // Build mais novo que a release: nunca oferece downgrade.
        assertFalse(AppUpdateLogic.isUpdateAvailable("9999999", 42, release))
        assertFalse(AppUpdateLogic.isUpdateAvailable("9999999", 99, release))
    }

    @Test fun chooseAssetByVariantAndAbi() {
        val assets = AppUpdateLogic.parseRelease(json)!!.assets
        assertEquals(
            "pi-mobile-0.0.1-release-arm64-v8a-abc1234.apk",
            AppUpdateLogic.chooseAsset(assets, debug = false, listOf("arm64-v8a", "armeabi-v7a"), "abc1234def5678")?.name,
        )
        assertEquals(
            "pi-mobile-0.0.1-debug-armeabi-v7a-abc1234.apk",
            AppUpdateLogic.chooseAsset(assets, debug = true, listOf("armeabi-v7a"), "abc1234def5678")?.name,
        )
        // ABI preferida ausente nos assets: cai p/ a próxima suportada.
        val onlyV7 = assets.filter { it.name.contains("armeabi") }
        assertEquals(
            "pi-mobile-0.0.1-release-armeabi-v7a-abc1234.apk",
            AppUpdateLogic.chooseAsset(onlyV7, debug = false, listOf("arm64-v8a", "armeabi-v7a"), "abc1234def5678")?.name,
        )
        assertNull(AppUpdateLogic.chooseAsset(assets, debug = false, listOf("x86_64"), "abc1234def5678"))
        // Asset de commit velho coexistindo nunca é escolhido.
        val mixed = listOf(AppUpdateLogic.Asset(
            "pi-mobile-0.0.1-release-arm64-v8a-0000000.apk", "https://example.com/old.apk",
        )) + assets
        assertEquals(
            "pi-mobile-0.0.1-release-arm64-v8a-abc1234.apk",
            AppUpdateLogic.chooseAsset(mixed, debug = false, listOf("arm64-v8a"), "abc1234def5678")?.name,
        )
        assertNull(
            AppUpdateLogic.chooseAsset(mixed, debug = false, listOf("arm64-v8a"), "fffffff0000"),
        )
    }

    @Test fun parseRealisticGithubJson() {
        // Forma real da API: uploader aninhado entre name e
        // browser_download_url, body depois dos assets.
        val realistic = """
            {"url":"https://api.github.com/repos/x/y/releases/1","tag_name":"v0.0.1",
             "target_commitish":"main","name":"Pi Mobile 0.0.1","draft":false,
             "assets":[{"url":"https://api.github.com/assets/1","id":1,
               "name":"pi-mobile-0.0.1-release-arm64-v8a-abc1234.apk",
               "uploader":{"login":"github-actions[bot]","id":41898282,"type":"Bot"},
               "content_type":"application/octet-stream","size":123,"download_count":0,
               "browser_download_url":"https://github.com/x/y/releases/download/v0.0.1/pi-mobile-0.0.1-release-arm64-v8a-abc1234.apk"}],
             "body":"Pi Mobile 0.0.1\r\n\r\ncommit: abc1234def5678\r\nversionCode: 42\r\n"}
        """.trimIndent()
        val release = AppUpdateLogic.parseRelease(realistic)!!
        assertEquals("abc1234def5678", release.commit)
        assertEquals(42, release.versionCode)
        assertEquals(1, release.assets.size)
        assertTrue(release.assets[0].downloadUrl.endsWith("abc1234.apk"))
    }
}
