package org.zlibraryno.mobile

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.*
import javax.net.ssl.SSLHandshakeException

class DavNetworkTest {
    private val wifi = DavLink(1)
    private val mobile = DavLink(2, cellularOnly = true)
    private val offline = DavLink(null)

    @Test fun localConnectionsDoNotRequirePublicInternet() {
        for (url in listOf("https://127.0.0.1:8443", "https://localhost", "https://[::1]/")) {
            assertEquals(DavRoute.LOCAL, DavConfig(url).route)
            assertNull(offline.blocked(DavConfig(url).route))
        }
        for (url in listOf("https://10.0.1.2", "https://nas.local", "https://192.168.0.1")) {
            val route = DavConfig(url).route
            assertEquals(DavRoute.LAN, route)
            assertNotNull(mobile.blocked(route))
            assertNotNull(offline.blocked(route))
            assertNull(wifi.blocked(route))
        }
        assertEquals(DavRoute.REMOTE, DavConfig("https://127.example.org").route)
        assertNull(mobile.blocked(DavRoute.REMOTE))
        assertNotNull(offline.blocked(DavRoute.REMOTE))
    }

    @Test fun eReaderWaitsForLanOnlyWhileRecordsAreOpen() = runBlocking {
        val links = MutableStateFlow(offline)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { links.awaitLocalNetwork(1500) }
        links.value = mobile
        yield()
        assertFalse(pending.isCompleted)
        links.value = wifi
        assertTrue(pending.await())
        assertEquals(0, links.subscriptionCount.value)
        links.value = offline
        assertFalse(links.awaitLocalNetwork(30))
        val closing = launch(start = CoroutineStart.UNDISPATCHED) { links.awaitLocalNetwork() }
        closing.cancelAndJoin()
        assertEquals(0, links.subscriptionCount.value)
    }

    @Test fun disconnectedBatchNeverMakesAnInitialRequestOrAutoRetries() = runBlocking {
        val links = MutableStateFlow(offline)
        var requests = 0
        assertTrue(runCatching { links.readBook(DavRoute.LAN) { requests++ } }.exceptionOrNull() is DavLinkLost)
        links.value = wifi
        yield()
        assertEquals(0, requests)
        links.readBook(DavRoute.LAN) { requests++ }
        assertEquals(1, requests)
        assertEquals(0, links.subscriptionCount.value)
    }

    @Test fun reconnectRequiresAUsableLinkAfterLossOrADirectNetworkChange() = runBlocking {
        val nas = DavLinkLost(DavRoute.LAN, wifi)
        val remote = DavLinkLost(DavRoute.REMOTE, wifi)
        assertEquals(listOf(false), flowOf(wifi, wifi).recovery(nas).toList())
        assertEquals(listOf(false, true), flowOf(wifi, offline, mobile, wifi).recovery(nas).toList())
        assertEquals(listOf(true), flowOf(mobile).recovery(remote).toList())
        assertEquals(listOf(false), flowOf(mobile).recovery(nas).toList())
        assertEquals(listOf(true), flowOf(DavLink(3)).recovery(nas).toList())
    }

    @Test fun aNetworkChangeInterruptsOnlyTheReadAndReleasesTheObserver() = runBlocking {
        for (next in listOf(offline, mobile, DavLink(3))) {
            val links = MutableStateFlow(wifi)
            val result = runCatching {
                withTimeout(1500) {
                    links.readBook(DavRoute.LAN) {
                        links.value = next
                        awaitCancellation()
                    }
                }
            }
            assertTrue(result.exceptionOrNull() is DavLinkLost)
            assertTrue(isActive)
            assertEquals(0, links.subscriptionCount.value)
        }
    }

    @Test fun userCancellationAndPerBookFailuresRemainDistinct() = runBlocking {
        val links = MutableStateFlow(wifi)
        for (e in listOf(Problem("HTTP 503"), Problem("文件已变化"), SSLHandshakeException("cert"),
            IOException("ENOSPC"), CancellationException("cancelled"))) {
            val failure = runCatching { links.readBook(DavRoute.LAN) { throw e } }.exceptionOrNull()
            // Coroutine stack trace recovery may copy exceptions at a suspension boundary.
            assertEquals(e.javaClass, failure?.javaClass)
            assertEquals(e.message, failure?.message)
        }
        for (e in listOf(UnknownHostException(), SocketTimeoutException(), ConnectException(), SocketException())) {
            assertTrue(runCatching { links.readBook(DavRoute.REMOTE) { throw e } }.exceptionOrNull() is DavLinkLost)
        }
        assertEquals(0, links.subscriptionCount.value)
    }

    @Test fun pauseOnlyDetachesTheActiveWebdavScope() {
        fun ticket(n: Int, scope: String): Ticket {
            val book = Book("dav-$n", "test", "", "TXT", "webdav:dav-$n")
            val item = CloudItem("test.txt", 10L, "", "", book, 0L, "", "", "")
            return Ticket(book, "", "", cloud = item, davScope = scope)
        }
        val active = ticket(1, "a")
        val pending = linkedMapOf("dav-2" to ticket(2, "a"), "dav-3" to ticket(3, "b"),
            "web" to Ticket(Book("web", "test", "", "EPUB", "https://example.org"), "", ""))
        assertEquals(setOf("dav-1", "dav-2"), pending.takeCloudBatch(active))
        assertEquals(listOf("dav-3", "web"), pending.keys.toList())
        val row = Entry(active.book, status = Status.NETWORK_PAUSED, cloudRequest = active.cloud!!.json().toString())
        assertTrue(row.canRetryCloud())
        assertFalse(row.copy(status = Status.CANCELLED).canRetryCloud())
        assertFalse(row.copy(status = Status.SAVED).canRetryCloud())
    }
}
