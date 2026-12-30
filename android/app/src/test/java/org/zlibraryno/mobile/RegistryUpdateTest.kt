package org.zlibraryno.mobile

import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.SocketTimeoutException
import javax.net.ssl.SSLHandshakeException

class RegistryUpdateTest {
    private val signed = File("../../src/sites.json").readBytes()

    @Test fun versionMustBeAnExactPositiveIntegerOnBothClients() {
        assertEquals(1L, registryVersion(1))
        assertEquals(9_007_199_254_740_991L, registryVersion(9_007_199_254_740_991L))
        for (input in listOf<Any>("1", 1.5, 0, -1L, 9_007_199_254_740_992L)) {
            assertThrows(IllegalArgumentException::class.java) { registryVersion(input) }
        }
    }

    private fun response(request: Request, status: Int, body: ByteArray = signed) =
        Response.Builder().request(request).code(status).protocol(Protocol.HTTP_1_1)
            .message("fixture").body(body.toResponseBody()).build()

    @Test fun successDoesNotCallBackup() {
        val result = fetchRegistry {
            assertNull(it.url.query)
            assertEquals("raw.githubusercontent.com", it.url.host)
            assertEquals("/lyx5710317/zlibraryno-sites/main/sites.json", it.url.encodedPath)
            response(it, 200)
        }
        assertArrayEquals(signed, result)
    }

    @Test fun manualRefreshUsesMinuteOnRawOnly() {
        val result = fetchRegistry(manualMinute = 123L) {
            assertEquals("https://raw.githubusercontent.com/lyx5710317/zlibraryno-sites/main/sites.json?check=123",
                it.url.toString())
            response(it, 200)
        }
        assertArrayEquals(signed, result)
    }

    @Test fun missingOrUnavailableRawUsesSameMainFileOnceAndStillNeedsSignature() {
        for (code in listOf(404, 503, -1)) {
            var count = 0
            val result = fetchRegistry {
                assertNull(it.header("Cookie"))
                assertNull(it.header("Authorization"))
                if (++count == 1) {
                    if (code == -1) throw SocketTimeoutException()
                    response(it, code)
                } else {
                    assertEquals("https://api.github.com/repos/lyx5710317/zlibraryno-sites/contents/sites.json?ref=main",
                        it.url.toString())
                    assertEquals("application/vnd.github.raw+json", it.header("Accept"))
                    response(it, 200)
                }
            }
            assertEquals(2, count)
            assertEquals(parseRegistry(signed), parseRegistry(result))
        }
        val tampered = fetchRegistry {
            if (it.url.host == "raw.githubusercontent.com") response(it, 404)
            else response(it, 200, signed.decodeToString().replace("verified", "revoked").toByteArray())
        }
        assertThrows(IllegalArgumentException::class.java) { parseRegistry(tampered) }
    }

    @Test fun bothMissingReportsFailureAndRedirectsOrInvalidContentNeverRetry() {
        for (code in listOf(404, 403, 429, 302, 200, -1)) {
            var attempts = 0
            val error = assertThrows(Problem::class.java) {
                fetchRegistry {
                    attempts++
                    if (code == -1) throw SSLHandshakeException("invalid")
                    response(it, code, ByteArray(65537))
                }
            }
            assertEquals(if (code == 404) 2 else 1, attempts)
            assertTrue(error.hint.contains("保留本机名单"))
        }
    }
    @Test fun migratedKeyAndReviewStates() {
        val list = parseRegistry(signed)
        val day = list.expires.minusDays(1)
        assertTrue(list.version >= 2L)
        val real = list.sites.keys.first()
        assertThrows(IllegalArgumentException::class.java) {
            parseRegistry(File("../../src/site-registry.json").readBytes())
        }
        assertEquals(SiteState.UNKNOWN, list.check("https://request.example", day))
        assertEquals(SiteState.SUSPICIOUS, list.check(real + ".invalid", day))
        assertEquals(SiteState.PAUSED, list.copy(sites = mapOf(real to "paused")).check(real, day))
        assertEquals(SiteState.INVALID, list.check("https://request.example/private?account=1", day))
        assertTrue(networkFailure(java.net.UnknownHostException()).contains("DNS"))
        assertTrue(networkFailure(SocketTimeoutException()).contains("超时"))
        assertTrue(networkFailure(SSLHandshakeException("fixture")).contains("请勿登录"))
    }
}
