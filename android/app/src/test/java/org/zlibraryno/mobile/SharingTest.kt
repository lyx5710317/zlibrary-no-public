package org.zlibraryno.mobile

import kotlinx.coroutines.*
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress

class SharingTest {
    @Test fun directoryHistoryRestoresBatchWithoutRequestingManualConfirmation() {
        val statuses = listOf(Delivery.SENDING, Delivery.COPIED, Delivery.EXISTS, Delivery.COPY_FAILED)
        val json = JSONArray()
        repeat(51) { index ->
            json.put(ShareRecord("key$index", "书 $index", Destination.KOREADER, statuses[index % 4]).json())
        }
        val restored = ShareRecord.load(json.toString())
        assertEquals(50, restored.size)
        assertTrue(restored.all { it.target == Destination.KOREADER })
        assertEquals(listOf(Delivery.INTERRUPTED, Delivery.COPIED, Delivery.EXISTS, Delivery.COPY_FAILED),
            restored.take(4).map { it.result })
    }

    @Test fun acceptsOnlyLiteralPrivateAddresses() {
        listOf("10.1.2.3", "http://172.31.1.1:8085/", "192.168.0.2:80", "[fd12::3]:8100")
            .forEach { assertNotNull(it, BooxAddress.parse(it)) }
        listOf("https://192.168.0.2", "127.0.0.1", "172.32.1.1", "192.168.01.3", "10.0.0.2:0",
            "10.0.0.2:65536", "10.0.0.2?secret", "10.0.0.1/a", "user@10.1.1.1", "8.8.8.8", "boox.local",
            "[::1]", "[::ffff:a00:1]", "10.0.0.1\r\nHost: evil", "10.2.4.256")
            .forEach { assertNull(it, BooxAddress.parse(it)) }
    }

    @Test fun historyDoesNotContainLinksAndRecoversAmbiguousSend() {
        val book = Book("https://sample/book/1", "测试书", "", "EPUB", "https://sample/secret")
        val pending = ShareRecord(book.shareKey(), book.title, Destination.BOOX, Delivery.SENDING)
        val shared = pending.copy(target = Destination.WEREAD, result = Delivery.FORWARDED)
        val json = JSONArray().put(pending.json()).put(shared.json()).toString()
        assertFalse(json.contains("https"))
        assertFalse(json.contains("sample"))
        assertEquals(listOf(pending.copy(result = Delivery.UNKNOWN), shared), ShareRecord.load(json))
        assertTrue(ShareRecord.load("{").isEmpty())
    }

    private val device = "{\"deviceName\":\"Note Air\"}"
    private val address = BooxAddress.parse("192.168.1.20:8085")!!
    private fun reply(value: String) = "HTTP/1.1 200 OK\r\nContent-Length: ${value.toByteArray().size}\r\n\r\n$value"

    // No connection to the LAN. Every request terminates on a disposable loopback server.
    private suspend fun simulate(answers: List<String>, files: List<String> = listOf("中文样书.epub"),
                                 block: suspend (BooxDrop) -> Unit) = coroutineScope {
        ServerSocket(0, 4, InetAddress.getLoopbackAddress()).use { listener ->
            listener.soTimeout = 4500
            val books = ByteArray(155000) { (it % 255).toByte() }
            val server = async(Dispatchers.IO) {
                val expected = files.iterator()
                for (answer in answers) listener.accept().use { socket ->
                    socket.soTimeout = 4000
                    val input = socket.getInputStream().buffered()
                    val headers = StringBuilder()
                    while (!headers.endsWith("\r\n\r\n")) {
                        val byte = input.read()
                        check(byte != -1 && headers.length < 4096)
                        headers.append(byte.toChar())
                    }
                    assertFalse(headers.contains("Cookie"))
                    assertTrue(headers.contains("Host: 192.168.1.20:8085"))
                    if (headers.startsWith("POST")) {
                        assertTrue(headers.startsWith("POST /api/storage/upload HTTP/1.1"))
                        val size = headers.toString().substringAfter("Content-Length: ").substringBefore("\r").toInt()
                        val body = input.readNBytes(size)
                        assertEquals(size, body.size)
                        val boundary = headers.toString().substringAfter("boundary=").substringBefore("\r")
                        val head = "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"${expected.next()}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
                        assertArrayEquals(head.toByteArray() + books + "\r\n--$boundary--\r\n".toByteArray(), body)
                    } else assertTrue(headers.startsWith("GET /api/device HTTP/1.1"))
                    if (answer == "WAIT") assertEquals(-1, input.read())
                    else socket.getOutputStream().write(answer.toByteArray())
                }
            }
            val client = BooxDrop(address) {
                object : Socket() {
                    override fun connect(endpoint: SocketAddress?, timeout: Int) {
                        super.connect(listener.localSocketAddress, timeout)
                    }
                }
            }
            block(client)
            server.await()
        }
    }

    private suspend fun send(client: BooxDrop, name: String = "中文样书.epub"): Receipt {
        val data = ByteArray(155000) { (it % 255).toByte() }
        var started = false
        var total = 0L
        val result = client.send("Note Air", name, data.size.toLong(), data.inputStream(),
            { started = true }) { assertTrue(started); assertTrue(it > total); total = it }
        assertEquals(data.size.toLong(), total)
        return result
    }

    @Test fun streamsOneMultipartAndRequiresPositiveReceipt() = runBlocking {
        val ok = "{\"successful\":true}"
        val cases = listOf(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${ok.length.toString(16)}\r\n$ok\r\n0\r\n\r\n" to Receipt.ACCEPTED,
            reply("{\"successful\":\"true\"}") to Receipt.UNKNOWN,
            reply("{\"successful\":false}") to Receipt.REJECTED,
            "HTTP/1.1 409 Conflict\r\n\r\n" to Receipt.REJECTED,
            "HTTP/1.1 302 Found\r\nLocation: http://example.invalid\r\n\r\n" to Receipt.UNKNOWN)
        for ((answer, expected) in cases) simulate(listOf(reply(device), answer)) { assertEquals(expected, send(it)) }
    }

    @Test fun changedDeviceOversizedReplyAndLostReceiptAreNeverSuccess() = runBlocking {
        simulate(listOf(reply("{\"model\":\"different\"}"))) {
            assertTrue(runCatching { send(it) }.exceptionOrNull() is Problem)
        }
        simulate(listOf("HTTP/1.1 200 OK\r\nContent-Length: 50000\r\n\r\n")) {
            assertTrue(runCatching { it.identify() }.isFailure)
        }
        simulate(listOf(reply(device), "")) { assertTrue(runCatching { send(it) }.isFailure) }
    }

    private val batch = listOf("山.epub", "山.EPUB", "海.epub", "林.epub").mapIndexed { i, title ->
        Entry(Book("test-$i", title, "", "EPUB", ""), Status.SAVED)
    }

    @Test fun batchSkipsDuplicateNamesAndStopsAtFirstUnconfirmedReceipt() = runBlocking {
        val yes = reply("{\"successful\":true}")
        for (second in listOf(yes, reply("{}"), reply("{\"successful\":false}"), "")) {
            val success = second == yes
            val files = if (success) listOf("山.epub", "海.epub", "林.epub") else listOf("山.epub", "海.epub")
            val replies = listOf(reply(device), yes, reply(device), second) +
                if (success) listOf(reply(device), yes) else emptyList()
            simulate(replies, files) { client ->
                val sent = mutableListOf<String>()
                val result = deliverBooxBatch(batch, { it.book.title }, { it }) { _, name ->
                    sent += name
                    send(client, name).delivery()
                }
                assertEquals(files, sent)
                assertEquals(1, result.skipped)
                assertEquals(if (success) 3 else 1, result.received)
                assertEquals(success, result.problem == null)
                assertTrue(result.summary.contains("跳过同名文件 1 本"))
            }
        }
    }

    @Test fun batchPreservesReceiptsOnFileErrorAndPropagatesCancellation() = runBlocking {
        val result = deliverBooxBatch(batch, {
            if (it == batch[2]) throw Problem("原文件已变化")
            it.book.title
        }, { it }) { _, _ -> Delivery.RECEIVED }
        assertEquals(BooxBatchResult(1, 1, "原文件已变化"), result)
        val failure = runCatching {
            deliverBooxBatch(batch, { it.book.title }, { it }) { _, _ -> throw CancellationException() }
        }.exceptionOrNull()
        assertTrue(failure is CancellationException)
    }

    @Test fun cancellationClosesSocketWhileAwaitingReceipt() = runBlocking {
        simulate(listOf(reply(device), "WAIT")) {
            val task = launch { send(it) }
            delay(350)
            withTimeout(1200) { task.cancelAndJoin() }
            assertTrue(task.isCancelled)
        }
    }
}
