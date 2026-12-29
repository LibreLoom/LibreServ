package net.plainskill.luna

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Code redemption and credential rotation against a real loopback HTTP server.
 * The server can send `X-Luna-Token-Rotation` and sees `X-Luna-Rotate-Token`.
 */
class LunaApiAuthTest {
    private data class Reply(
        val code: Int,
        val body: String,
        val headers: Map<String, String> = emptyMap(),
    )

    private data class Seen(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private lateinit var server: ServerSocket
    private val seen = CopyOnWriteArrayList<Seen>()
    private val replies = HashMap<String, Reply>()
    private val rotatedBack: MutableList<String> = CopyOnWriteArrayList()
    private val reconnectCalls = ArrayList<Int>()
    @Volatile private var replyStarted: CountDownLatch? = null
    @Volatile private var holdReply: CountDownLatch? = null
    private var savedRotated: ((String, String?) -> Unit)? = null
    private var savedReconnect: ((String?) -> Unit)? = null
    private var savedNonce: (() -> String?)? = null
    private var savedActiveToken: (() -> String?)? = null
    private val base get() = "http://127.0.0.1:${server.localPort}"

    private fun readLine(input: InputStream): String? {
        val line = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (line.size() == 0) null else line.toString(Charsets.ISO_8859_1)
            if (b == '\n'.code) return line.toString(Charsets.ISO_8859_1).trimEnd('\r')
            line.write(b)
        }
    }

    @Before
    fun start() {
        savedRotated = LunaApi.onTokenRotated
        savedReconnect = LunaApi.onReconnectNeeded
        savedNonce = LunaApi.sessionNonce
        savedActiveToken = LunaApi.activeToken
        LunaApi.onTokenRotated = { token, _ -> rotatedBack += token }
        LunaApi.onReconnectNeeded = { _ -> reconnectCalls += 1 }
        LunaApi.sessionNonce = null
        LunaApi.activeToken = null
        LunaApi.clearRotations()
        server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        Thread {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (_: Exception) { break }
                socket.use { sock ->
                    val input = sock.getInputStream()
                    val request = readLine(input) ?: return@use
                    val (method, target) = request.split(" ").let { it[0] to it[1] }
                    val headers = HashMap<String, String>()
                    while (true) {
                        val line = readLine(input)
                        if (line.isNullOrEmpty()) break
                        val i = line.indexOf(':')
                        if (i > 0) headers[line.substring(0, i).lowercase()] = line.substring(i + 1).trim()
                    }
                    val length = headers["content-length"]?.toInt() ?: 0
                    val body = ByteArray(length)
                    var got = 0
                    while (got < length) {
                        val n = input.read(body, got, length - got)
                        if (n < 0) break
                        got += n
                    }
                    seen += Seen(method, target, headers, body)
                    replyStarted?.countDown()
                    try {
                        holdReply?.await(5, TimeUnit.SECONDS)
                    } catch (_: Exception) {
                    }
                    val reply = replies["$method $target"] ?: Reply(404, "{}")
                    val out = reply.body.toByteArray(Charsets.UTF_8)
                    val extra = reply.headers.entries.joinToString("") { "${it.key}: ${it.value}\r\n" }
                    val head = "HTTP/1.1 ${reply.code} X\r\nContent-Type: application/json\r\n" +
                        extra +
                        "Content-Length: ${out.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().apply {
                        write(head.toByteArray(Charsets.ISO_8859_1))
                        write(out)
                        flush()
                    }
                }
            }
        }.apply { isDaemon = true }.start()
    }

    @After
    fun stop() {
        LunaApi.onTokenRotated = savedRotated
        LunaApi.onReconnectNeeded = savedReconnect
        LunaApi.sessionNonce = savedNonce
        LunaApi.activeToken = savedActiveToken
        LunaApi.clearRotations()
        server.close()
    }

    private fun apiError(block: () -> Unit): LunaApi.ApiException {
        try {
            block()
        } catch (e: LunaApi.ApiException) {
            return e
        }
        fail("expected an ApiException")
        throw AssertionError()
    }

    @Test
    fun redeemCodeStillWorksWhileSignedOut() {
        LunaApi.sessionNonce = { null }
        LunaApi.activeToken = { null }
        replies["GET /api/v1/auth/me"] = Reply(
            200,
            """{"id":"u1","username":"max"}""",
            mapOf("X-Luna-Token-Rotation" to "fresh-token"),
        )
        val result = LunaApi.redeemCode(base, "the-code")
        assertEquals("fresh-token", result.token)
    }

    @Test
    fun aRequestFromAReplacedSessionIsAbortedBeforeItIsSent() {
        LunaApi.sessionNonce = { "new-nonce" }
        LunaApi.activeToken = { "new-token" }
        replies["GET /api/v1/drives"] = Reply(200, "[]")
        try {
            LunaApi.listDrives(base, "old-token")
            fail("expected a stale-session abort")
        } catch (_: LunaApi.StaleSessionException) {
        }
        assertTrue(seen.isEmpty())
        assertTrue(reconnectCalls.isEmpty())
    }

    @Test
    fun aDownloadFromAReplacedSessionIsAbortedBeforeItIsSent() {
        LunaApi.sessionNonce = { "new-nonce" }
        LunaApi.activeToken = { "new-token" }
        val dest = File.createTempFile("luna-stale-download-", ".vcf")
        try {
            try {
                LunaApi.downloadContent(base, "old-token", "d1", "contacts.vcf", dest)
                fail("expected a stale-session abort")
            } catch (_: LunaApi.StaleSessionException) {
            }
            assertTrue(seen.isEmpty())
            assertTrue(reconnectCalls.isEmpty())
        } finally {
            dest.delete()
        }
    }

    @Test
    fun aBlankOrMissingActiveTokenWithANonceIsStale() {
        LunaApi.sessionNonce = { "nonce" }
        replies["GET /api/v1/drives"] = Reply(200, "[]")
        for (active in listOf<() -> String?>({ null }, { "   " })) {
            LunaApi.activeToken = active
            try {
                LunaApi.listDrives(base, "tok")
                fail("expected a stale-session abort")
            } catch (_: LunaApi.StaleSessionException) {
            }
        }
        assertTrue(seen.isEmpty())
        assertTrue(reconnectCalls.isEmpty())
    }

    @Test
    fun aLate401FromAnEndedSessionDoesNotAskTheNewSessionToReconnect() {
        var nonce = "first-nonce"
        var token = "first-token"
        LunaApi.sessionNonce = { nonce }
        LunaApi.activeToken = { token }
        replies["GET /api/v1/drives"] = Reply(
            401,
            """{"error":"This app needs to sign in again."}""",
        )
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        replyStarted = started
        holdReply = release
        val failure = AtomicReference<Exception?>(null)
        val request = Thread {
            try {
                LunaApi.listDrives(base, "first-token")
            } catch (e: Exception) {
                failure.set(e)
            }
        }
        request.start()
        assertTrue(started.await(5, TimeUnit.SECONDS))
        nonce = "second-nonce"
        token = "second-token"
        release.countDown()
        request.join(5000)
        val error = failure.get()
        assertTrue(error is LunaApi.ApiException)
        val api = error as LunaApi.ApiException
        assertTrue(api.unauthorized)
        assertTrue("the rejection belongs to the old session", api.stale)
        assertEquals("first-nonce", api.sessionNonce)
        assertTrue("the new session must not be signed out", reconnectCalls.isEmpty())
    }

    @Test
    fun aCurrentSession401TriggersReconnectWithItsNonce() {
        var seenNonce: String? = null
        LunaApi.sessionNonce = { "current-nonce" }
        LunaApi.activeToken = { "current-token" }
        LunaApi.onReconnectNeeded = { nonce -> seenNonce = nonce; reconnectCalls += 1 }
        replies["GET /api/v1/drives"] = Reply(401, """{"error":"Sign in to Luna first."}""")
        val e = apiError { LunaApi.listDrives(base, "current-token") }
        assertEquals(401, e.code)
        assertFalse(e.stale)
        assertEquals("current-nonce", e.sessionNonce)
        assertEquals(1, reconnectCalls.size)
        assertEquals("current-nonce", seenNonce)
    }

    @Test
    fun redeemCodeKeepsTheRotatedCredentialFromTheHeader() {
        replies["GET /api/v1/auth/me"] = Reply(
            200,
            """{"id":"u1","username":"max","display_name":"Max Mustermann"}""",
            mapOf("X-Luna-Token-Rotation" to "fresh-token"),
        )
        val result = LunaApi.redeemCode(base, "the-code")
        assertEquals("fresh-token", result.token)
        assertEquals("Max Mustermann", result.user.displayName)
        val call = seen.single()
        assertEquals("GET", call.method)
        assertEquals("/api/v1/auth/me", call.path)
        assertEquals("Bearer the-code", call.headers["authorization"])
        assertTrue("redemption waits for saveSession", rotatedBack.isEmpty())
    }

    @Test
    fun aStaticCodeStaysWhenLunaSendsNoRotationHeader() {
        replies["GET /api/v1/auth/me"] = Reply(200, """{"id":"u1","username":"max"}""")
        val result = LunaApi.redeemCode(base, "static-code")
        assertEquals("static-code", result.token)
        assertEquals("max", result.user.username)
    }

    @Test
    fun aBadCodeGetsTheCodeMessageWithoutTriggeringReconnect() {
        replies["GET /api/v1/auth/me"] = Reply(401, """{"error":"unauthorized"}""")
        val e = apiError { LunaApi.redeemCode(base, "bad-code") }
        assertEquals(401, e.code)
        assertFalse(e.reuseDetected)
        assertEquals(
            "That code didn't work. Choose Add a device in Luna -> Settings -> Devices for a new code.",
            e.message,
        )
        assertTrue(reconnectCalls.isEmpty())
    }

    @Test
    fun aNullAuthMeAnswerDuringRedemptionIsABadCodeNotAReconnect() {
        replies["GET /api/v1/auth/me"] = Reply(200, "null")
        val e = apiError { LunaApi.redeemCode(base, "bad-code") }
        assertEquals(401, e.code)
        assertFalse(e.reuseDetected)
        assertEquals(
            "That code didn't work. Choose Add a device in Luna -> Settings -> Devices for a new code.",
            e.message,
        )
        assertTrue(reconnectCalls.isEmpty())
    }

    @Test
    fun authMeNullForASavedCredentialIsUnauthorizedAndTriggersReconnect() {
        replies["GET /api/v1/auth/me"] = Reply(200, "null")
        val e = apiError { LunaApi.authMe(base, "stale-token") }
        assertEquals(401, e.code)
        assertFalse(e.reuseDetected)
        assertEquals("This app needs to sign in again.", e.message)
        assertEquals(1, reconnectCalls.size)
    }

    @Test
    fun rotateTokenNullForASavedCredentialIsUnauthorizedAndTriggersReconnect() {
        replies["GET /api/v1/auth/me"] = Reply(200, "null")
        val e = apiError { LunaApi.rotateToken(base, "stale-token") }
        assertEquals(401, e.code)
        assertFalse(e.reuseDetected)
        assertEquals("This app needs to sign in again.", e.message)
        assertEquals(1, reconnectCalls.size)
        assertEquals("1", seen.single().headers["x-luna-rotate-token"])
    }

    @Test
    fun aSignInFirst401StillTriggersReconnect() {
        replies["GET /api/v1/drives"] = Reply(
            401,
            """{"error":"Sign in to Luna first."}""",
        )
        val e = apiError { LunaApi.listDrives(base, "unknown-token") }
        assertEquals(401, e.code)
        assertFalse(e.reuseDetected)
        assertEquals("This app needs to sign in again.", e.message)
        assertEquals(1, reconnectCalls.size)
    }

    @Test
    fun anAuthenticatedResponseRotationIsSavedAndUsedForLaterCalls() {
        replies["GET /api/v1/drives"] = Reply(
            200,
            "[]",
            mapOf("X-Luna-Token-Rotation" to "next-token"),
        )
        LunaApi.listDrives(base, "old-token")
        assertEquals(listOf("next-token"), rotatedBack)

        replies["GET /api/v1/drives"] = Reply(200, "[]")
        LunaApi.listDrives(base, "old-token")
        assertEquals("Bearer next-token", seen[1].headers["authorization"])
    }

    @Test
    fun downloadContentAlsoSavesTheRotatedCredential() {
        replies["GET /api/v1/drives/d1/files/content?path=contacts.vcf"] = Reply(
            200,
            "BEGIN:VCARD",
            mapOf("X-Luna-Token-Rotation" to "download-token"),
        )
        val dest = File.createTempFile("luna-download-", ".vcf")
        try {
            LunaApi.downloadContent(base, "old-token", "d1", "contacts.vcf", dest)
            assertEquals("BEGIN:VCARD", dest.readText())
            assertEquals(listOf("download-token"), rotatedBack)
        } finally {
            dest.delete()
        }
    }

    @Test
    fun aReusedTokenIsFlaggedAndTriggersReconnect() {
        replies["GET /api/v1/drives"] = Reply(
            401,
            """{"error":"This app needs to sign in again."}""",
        )
        val e = apiError { LunaApi.listDrives(base, "revoked") }
        assertEquals(401, e.code)
        assertTrue(e.reuseDetected)
        assertEquals("This app needs to sign in again.", e.message)
        assertEquals(1, reconnectCalls.size)
    }

    @Test
    fun rotateTokenSendsTheRotationHeaderAndReturnsTheNewCredential() {
        replies["GET /api/v1/auth/me"] = Reply(
            200,
            """{"id":"u1","username":"max"}""",
            mapOf("X-Luna-Token-Rotation" to "rotated-token"),
        )
        val next = LunaApi.rotateToken(base, "old-token")
        assertEquals("rotated-token", next)
        val call = seen.single()
        assertEquals("1", call.headers["x-luna-rotate-token"])
        assertEquals("Bearer old-token", call.headers["authorization"])
        assertEquals(listOf("rotated-token"), rotatedBack)
    }

    @Test
    fun aRejectedRotationRequestIsADeadCredential() {
        replies["GET /api/v1/auth/me"] = Reply(
            401,
            """{"error":"This app needs to sign in again."}""",
        )
        val e = apiError { LunaApi.rotateToken(base, "revoked") }
        assertEquals(401, e.code)
        assertTrue(e.reuseDetected)
        assertEquals("This app needs to sign in again.", e.message)
        assertEquals(1, reconnectCalls.size)
        assertEquals("1", seen.single().headers["x-luna-rotate-token"])
    }

    @Test
    fun aRotationHeaderOnAnErrorResponseIsStillSavedAndUsed() {
        replies["GET /api/v1/drives"] = Reply(
            403,
            """{"error":"Not allowed."}""",
            mapOf("X-Luna-Token-Rotation" to "after-error"),
        )
        val e = apiError { LunaApi.listDrives(base, "old-token") }
        assertEquals(403, e.code)
        assertEquals(listOf("after-error"), rotatedBack)

        replies["GET /api/v1/drives"] = Reply(200, "[]")
        LunaApi.listDrives(base, "old-token")
        assertEquals("Bearer after-error", seen[1].headers["authorization"])
    }

    @Test
    fun anHttpsAddressUsesTlsInsteadOfTheCleartextSocketPath() {
        val tls = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val firstByte = AtomicInteger(-1)
        val accepted = CountDownLatch(1)
        Thread {
            try {
                tls.accept().use { sock ->
                    firstByte.set(sock.getInputStream().read())
                    accepted.countDown()
                }
            } catch (_: Exception) {
            }
        }.apply { isDaemon = true }.start()
        try {
            try {
                LunaApi.checkCompat("https://127.0.0.1:${tls.localPort}")
                fail("expected a TLS failure against a plain socket")
            } catch (_: Exception) {
            }
            assertTrue(accepted.await(5, TimeUnit.SECONDS))
            // 0x16 is a TLS handshake record. The cleartext socket path would
            // have sent a plain "GET" instead.
            assertEquals(0x16, firstByte.get())
        } finally {
            tls.close()
        }
    }
}
