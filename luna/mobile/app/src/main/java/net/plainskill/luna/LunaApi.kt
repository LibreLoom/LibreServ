package net.plainskill.luna

import org.json.JSONObject
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL

/**
 * Minimal Luna HTTP client for backups and restores. Sign-in uses a code from
 * Luna -> Settings -> Devices, which rotates on first use and periodically
 * afterwards. Uploads use the chunked protocol: create -> PUT ranges -> complete.
 */
object LunaApi {
    // Luna accepts at least 8 MiB per chunk (lunad's MIN_UPLOAD_CHUNK_BYTES, same as the
    // web app); bigger chunks mean fewer round trips per photo.
    const val CHUNK_SIZE = 8 * 1024 * 1024
    /** Luna's one message for a locked drive, matching `files::DRIVE_LOCKED_MSG`. */
    const val DRIVE_LOCKED_MSG = "This drive is locked. Enter its password to open its files."
    private const val REUSE_MESSAGE = "This app needs to sign in again."
    private const val ROTATE_RESPONSE_HEADER = "X-Luna-Token-Rotation"
    private const val ROTATE_REQUEST_HEADER = "X-Luna-Rotate-Token"
    private val deadlineMs = ThreadLocal<Long?>()

    /**
     * The current session nonce. The application installs this so every
     * request remembers which session it belongs to; late responses from an
     * ended session can't rotate or sign out the next one.
     */
    @Volatile
    var sessionNonce: (() -> String?)? = null

    /** The credential saved for the current session, used to drop stale requests. */
    @Volatile
    var activeToken: (() -> String?)? = null

    private const val STALE_SESSION = "\u0000stale-session"

    /**
     * Called with every fresh credential Luna returns in
     * `X-Luna-Token-Rotation`, and the session nonce that made the request.
     * The application installs this so all call sites persist rotation
     * without passing a Context through every API method.
     */
    @Volatile
    var onTokenRotated: ((String, String?) -> Unit)? = null

    /**
     * Called when Luna rejects the saved credential, with the session nonce
     * that made the request, so the app asks to sign in again.
     */
    @Volatile
    var onReconnectNeeded: ((String?) -> Unit)? = null

    // Serialize requests so two calls cannot reuse the token the other just
    // rotated away. Calls made with an already-replaced token are mapped to
    // the newest one before they leave the phone.
    private val requestLock = Any()
    private val rotationLock = Any()
    private val rotations = HashMap<String, MutableMap<String, String>>()

    /** Drop in-memory rotation links when a session ends. */
    fun clearRotations() {
        synchronized(rotationLock) { rotations.clear() }
    }

    fun <T> withDeadline(ms: Long, block: () -> T): T {
        val previous = deadlineMs.get()
        deadlineMs.set(System.currentTimeMillis() + ms)
        return try {
            block()
        } finally {
            if (previous == null) deadlineMs.remove() else deadlineMs.set(previous)
        }
    }

    private fun remainingTimeoutMs(fallback: Int): Int {
        val deadline = deadlineMs.get() ?: return fallback
        val left = deadline - System.currentTimeMillis()
        if (left <= 0L) {
            throw java.io.IOException("timed out")
        }
        return left.toInt().coerceAtMost(fallback).coerceAtLeast(250)
    }

    class ApiException(
        val code: Int,
        message: String,
        /** Luna's machine-readable reason (`"bad_name"`, `"drive_locked"`), when it sent one. */
        val reason: String? = null,
        /** Luna refused a rotated token; the app must sign in again. */
        val reuseDetected: Boolean = false,
        /** The rejection belongs to a session that already ended or was replaced. */
        val stale: Boolean = false,
        /** The session nonce that made the request, when it had one. */
        val sessionNonce: String? = null,
    ) : Exception(message) {
        val unauthorized get() = code == 401

        /** The drive locked while this app was using it; only its password fixes this. */
        val driveLocked get() = code == 423 || reason == "drive_locked"

        /** Luna can never store this one file on this drive, so retrying it is pointless. */
        val fileRefused get() = code == 400 && reason in REFUSED_FILE_REASONS
    }

    private val REFUSED_FILE_REASONS = setOf("bad_name", "name_case_clash", "file_too_big_for_drive")

    /** [displayName] is what the app shows; the username when the person has no display name. */
    data class UserInfo(val id: String, val username: String, val displayName: String)

    /** The signed-in person and the credential to keep after redeeming a code. */
    data class AuthResult(val user: UserInfo, val token: String)

    /** A native drive state, so every screen shows the same badge and next step. */
    enum class DriveState(val badge: String?) {
        READY(null),
        LOCKED("locked"),
        ERASING("being erased"),
        DISCONNECTED("not plugged in"),
        READ_ONLY("read only for you");

        val isUsable: Boolean get() = this == READY
    }

    /**
     * An older Luna sends no flags, so a missing flag reads as [DriveState.READY].
     */
    data class Drive(val id: String, val label: String, val state: DriveState = DriveState.READY) {
        /** Short suffix for the list, or null when the drive is usable. */
        val unavailable: String? get() = state.badge

        val isUsable: Boolean get() = state.isUsable

        /** The name to show in a list: the label, plus why it can't be used. */
        val displayName: String get() = if (isUsable) label else "$label ($unavailable)"

        /**
         * What to tell the person when Luna can't use this drive, with the
         * step that actually fixes it. Null when the drive is usable.
         */
        val unavailableHelp: String? get() = when (state) {
            DriveState.READY -> null
            DriveState.LOCKED -> "The drive $label is locked. Enter its password in Luna's Files page, then tap Back up now."
            DriveState.ERASING -> "Luna is erasing the drive $label. Wait for it to finish, then tap Back up now."
            DriveState.DISCONNECTED -> "$label is not plugged in. Plug it in, then tap Back up now."
            // Luna sets this flag for members only; an Admin can always write.
            DriveState.READ_ONLY -> "You can't save to $label. Ask an Admin for Write on it."
        }
    }
    data class FileEntry(
        val name: String,
        val kind: String,
        val isPrivate: Boolean = false,
        /** An ordinary item protected by a private parent folder. */
        val inPrivate: Boolean = false,
        val size: Long = 0L,
        val modified: Long = 0L,
    ) {
        val isDir: Boolean get() = kind == "dir"
    }

    /** Thrown when Luna and this app can't work together; not worth retrying. */
    class IncompatibleException(message: String) : Exception(message)

    /**
     * Thrown before a request leaves the phone when it belongs to a session
     * that has ended or been replaced. Not an auth rejection, so it never
     * triggers reconnect or signs out the new session.
     */
    class StaleSessionException : Exception("The sign-in changed before this request was sent.")

    /** Asks Luna (no sign-in needed) which API it speaks and compares it with [CLIENT_API]. */
    fun checkCompat(baseUrl: String): Compat {
        val result = exchange(baseUrl, "/api/v1/health", "GET", null, null, null)
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "That address did not answer like a Luna. Check the Luna address, then try again.",
            )
        }
        return Compatibility.check(Compatibility.parseApi(String(result.body, Charsets.UTF_8)))
    }

    /** Throws [IncompatibleException] with a plain message unless Luna and this app match. */
    fun requireCompatible(baseUrl: String) {
        Compatibility.message(checkCompat(baseUrl))?.let { throw IncompatibleException(it) }
    }

    fun authMe(baseUrl: String, token: String): UserInfo {
        val result = exchange(baseUrl, "/api/v1/auth/me", "GET", token, null, null)
        if (result.code == 401) {
            throw unauthorized(result)
        }
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't confirm your sign-in. Check the Luna address, then try again.",
            )
        }
        return parseUserOrNull(String(result.body, Charsets.UTF_8))
            ?: throw rejectedSession(result.session)
    }

    /**
     * Redeem a sign-in code through `GET /api/v1/auth/me`. An enrollment code
     * answers with the first ordinary credential in `X-Luna-Token-Rotation`;
     * a static token has no rotation header and stays as entered.
     */
    fun redeemCode(baseUrl: String, code: String): AuthResult {
        val result = exchange(
            baseUrl,
            "/api/v1/auth/me",
            "GET",
            code,
            null,
            null,
            persistRotation = false,
            sessionBound = false,
        )
        if (result.code == 401) {
            throw ApiException(401, badCodeMessage())
        }
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't confirm your sign-in. Check the Luna address, then try again.",
            )
        }
        val user = parseUserOrNull(String(result.body, Charsets.UTF_8))
            ?: throw ApiException(401, badCodeMessage())
        val rotated = result.rotatedToken?.trim().orEmpty()
        return AuthResult(user, rotated.ifEmpty { code })
    }

    /**
     * Ask Luna to rotate the current credential. Sends `X-Luna-Rotate-Token: 1`;
     * Luna enforces its own minimum one-hour spacing and returns the new token
     * in `X-Luna-Token-Rotation` when it rotated.
     */
    fun rotateToken(baseUrl: String, token: String): String? {
        val result = exchange(
            baseUrl,
            "/api/v1/auth/me",
            "GET",
            token,
            null,
            mapOf(ROTATE_REQUEST_HEADER to "1"),
        )
        if (result.code == 401) {
            throw unauthorized(result)
        }
        if (result.code !in 200..299) {
            throw failureFor(result)
        }
        if (parseUserOrNull(String(result.body, Charsets.UTF_8)) == null) {
            throw rejectedSession(result.session)
        }
        return result.rotatedToken?.trim()?.takeIf { it.isNotEmpty() }
    }

    fun listDrives(baseUrl: String, token: String): List<Drive> {
        val result = exchange(baseUrl, "/api/v1/drives", "GET", token, null, null)
        if (result.code == 401) throw unauthorized(result)
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't list your drives. Try again.",
            )
        }
        return parseDrives(String(result.body, Charsets.UTF_8))
    }

    fun resolveDriveId(baseUrl: String, token: String, preferredId: String?): String {
        val drives = listDrives(baseUrl, token)
        if (drives.isEmpty()) {
            throw ApiException(
                404,
                "No drives found on Luna. Make sure the drive is plugged in, or ask an Admin for access to a drive.",
            )
        }
        if (!preferredId.isNullOrBlank()) {
            val match = drives.firstOrNull { it.id == preferredId }
                ?: throw ApiException(
                    404,
                    "Luna no longer shows the drive you picked. Make sure it is plugged in, or ask an Admin for access to it.",
                )
            // Say what is really wrong before asking Luna to accept bytes.
            // A locked drive is a state (423 drive_locked), not a permission
            // problem or a missing drive.
            match.unavailableHelp?.let {
                throw ApiException(
                    if (match.state == DriveState.LOCKED) 423 else 409,
                    it,
                    if (match.state == DriveState.LOCKED) "drive_locked" else "drive_unavailable",
                )
            }
            return match.id
        }
        // Start on a drive Luna can use right now, not one that is locked or unplugged.
        val usable = drives.firstOrNull { it.isUsable }
            ?: throw ApiException(
                if (drives.firstOrNull()?.state == DriveState.LOCKED) 423 else 409,
                drives.first().unavailableHelp ?: "Luna can't use any of its drives right now. Try again.",
                if (drives.first().state == DriveState.LOCKED) "drive_locked" else "drive_unavailable",
            )
        return usable.id
    }

    fun parseUser(body: String): UserInfo =
        parseUserOrNull(body) ?: throw ApiException(401, badTokenMessage())

    private fun parseUserOrNull(body: String): UserInfo? {
        val trimmed = body.trim()
        if (trimmed.isEmpty() || trimmed == "null") return null
        val username = JsonFields.string(trimmed, "username").orEmpty()
        if (username.isEmpty()) return null
        val displayName = JsonFields.string(trimmed, "display_name")
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: username
        return UserInfo(JsonFields.string(trimmed, "id").orEmpty(), username, displayName)
    }

    /** The drive's state, from the flags on `GET /api/v1/drives`. */
    internal fun driveState(drive: String): DriveState = when {
        JsonFields.bool(drive, "locked") == true -> DriveState.LOCKED
        JsonFields.bool(drive, "formatting") == true -> DriveState.ERASING
        JsonFields.bool(drive, "mounted") == false -> DriveState.DISCONNECTED
        JsonFields.bool(drive, "writable") == false -> DriveState.READ_ONLY
        else -> DriveState.READY
    }

    fun parseDrives(body: String): List<Drive> {
        val out = ArrayList<Drive>()
        for (obj in JsonFields.objects(body)) {
            val id = JsonFields.string(obj, "id").orEmpty()
            if (id.isEmpty()) continue
            val label = JsonFields.string(obj, "label").orEmpty().ifEmpty { id }
            out.add(Drive(id, label, driveState(obj)))
        }
        return out
    }

    fun listFiles(baseUrl: String, token: String, driveId: String, path: String): List<FileEntry> {
        val encPath = java.net.URLEncoder.encode(path, Charsets.UTF_8.name()).replace("+", "%20")
        val encId = java.net.URLEncoder.encode(driveId, Charsets.UTF_8.name()).replace("+", "%20")
        val result = exchange(baseUrl, "/api/v1/drives/$encId/files?path=$encPath", "GET", token, null, null)
        if (result.code == 401) throw unauthorized(result)
        if (result.code == 423) throw lockedResult()
        if (result.code == 403) {
            throw ApiException(
                403,
                "Luna won't open that folder. Choose another folder.",
            )
        }
        if (result.code == 404) {
            throw ApiException(
                404,
                "Luna can't find that folder. Pick another folder, or create a new one.",
            )
        }
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't open that folder. Try again.",
            )
        }
        return parseFiles(String(result.body, Charsets.UTF_8))
    }

    /** One name match from `GET /api/v1/search`. [modified] is Unix seconds. */
    data class SearchHit(
        val driveId: String,
        val path: String,
        val parent: String,
        val name: String,
        val kind: String,
        val size: Long,
        val modified: Long,
        val isPrivate: Boolean,
        val inPrivate: Boolean,
    )

    /**
     * Finds files by name across every drive the signed-in person can open.
     * `quick=1` skips the slower text and meaning passes.
     */
    fun search(baseUrl: String, token: String, query: String, limit: Int = 20): List<SearchHit> {
        val enc = java.net.URLEncoder.encode(query, Charsets.UTF_8.name()).replace("+", "%20")
        val result = exchange(
            baseUrl,
            "/api/v1/search?q=$enc&kind=file&quick=1&limit=$limit",
            "GET",
            token,
            null,
            null,
        )
        if (result.code == 401) throw unauthorized(result)
        if (result.code == 404) {
            throw ApiException(
                404,
                "This Luna can't search for copies. Choose the folder with your contacts copy instead.",
            )
        }
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't search its files. Try again, or choose the folder with your contacts copy.",
            )
        }
        return parseSearchHits(String(result.body, Charsets.UTF_8))
    }

    fun parseSearchHits(body: String): List<SearchHit> {
        val out = ArrayList<SearchHit>()
        val hits = try {
            JSONObject(body).optJSONArray("hits") ?: return out
        } catch (_: Exception) {
            return out
        }
        for (i in 0 until hits.length()) {
            val hit = hits.optJSONObject(i) ?: continue
            val driveId = hit.optString("drive_id")
            val name = hit.optString("name")
            if (driveId.isEmpty() || name.isEmpty()) continue
            val parent = hit.optString("parent")
            out.add(
                SearchHit(
                    driveId = driveId,
                    parent = parent,
                    path = hit.optString("path").ifEmpty { joinPath(parent, name) },
                    name = name,
                    kind = hit.optString("kind", "file"),
                    size = hit.optLong("size"),
                    modified = hit.optLong("modified"),
                    isPrivate = hit.optBoolean("private"),
                    inPrivate = hit.optBoolean("in_private"),
                ),
            )
        }
        return out
    }

    /** A file's bytes as text, for small sidecars. Refuses anything above [maxBytes]. */
    fun contentText(baseUrl: String, token: String, driveId: String, path: String, maxBytes: Int = 64 * 1024): String {
        val encPath = java.net.URLEncoder.encode(path, Charsets.UTF_8.name()).replace("+", "%20")
        val encId = java.net.URLEncoder.encode(driveId, Charsets.UTF_8.name()).replace("+", "%20")
        val result = exchange(
            baseUrl,
            "/api/v1/drives/$encId/files/content?path=$encPath",
            "GET",
            token,
            null,
            null,
        )
        if (result.code == 401) throw unauthorized(result)
        if (result.code == 423) throw lockedResult()
        if (result.code == 404) {
            throw ApiException(404, "Luna can't find that file anymore.", "not_found")
        }
        if (result.code !in 200..299) {
            throw ApiException(
                result.code,
                "Luna couldn't open that file. Try again.",
            )
        }
        if (result.body.size > maxBytes) {
            throw ApiException(413, "That file is bigger than this app expected.")
        }
        return String(result.body, Charsets.UTF_8)
    }

    /**
     * Downloads a file straight to [dest], a buffer at a time, so a large
     * address book never sits in memory. Returns the byte count.
     */
    fun downloadContent(baseUrl: String, token: String, driveId: String, path: String, dest: java.io.File): Long =
        synchronized(requestLock) {
            val encPath = java.net.URLEncoder.encode(path, Charsets.UTF_8.name()).replace("+", "%20")
            val encId = java.net.URLEncoder.encode(driveId, Charsets.UTF_8.name()).replace("+", "%20")
            val usedToken = resolveTokenLocked(baseUrl, token)
            val session = sessionFor(token, usedToken)
            if (session == STALE_SESSION) throw StaleSessionException()
            val url = URL(baseUrl.trimEnd('/') + "/api/v1/drives/$encId/files/content?path=$encPath")
            val headers = linkedMapOf(
                "Accept" to "application/octet-stream",
                "Authorization" to "Bearer $usedToken",
            )
            dest.parentFile?.mkdirs()
            try {
                if (url.protocol == "http" && PrivateLan.allowsCleartext(url.host)) {
                    downloadSocket(url, headers, dest, baseUrl, usedToken, session)
                } else {
                    val conn = url.openConnection() as HttpURLConnection
                    try {
                        conn.connectTimeout = remainingTimeoutMs(15000)
                        conn.readTimeout = remainingTimeoutMs(120000)
                        conn.requestMethod = "GET"
                        headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
                        val code = conn.responseCode
                        val rotated = conn.getHeaderField(ROTATE_RESPONSE_HEADER)?.trim().orEmpty()
                        if (rotated.isNotEmpty()) observeRotationLocked(baseUrl, usedToken, rotated, session)
                        if (code !in 200..299) {
                            val text = conn.errorStream?.use { String(it.readBytes(), Charsets.UTF_8) }.orEmpty()
                            throw downloadFailed(code, text, session)
                        }
                        conn.inputStream.use { input ->
                            dest.outputStream().use { out -> input.copyTo(out, 64 * 1024) }
                        }
                    } finally {
                        conn.disconnect()
                    }
                }
            } catch (e: Exception) {
                dest.delete()
                throw e
            }
        }

    private fun downloadSocket(
        url: URL,
        headers: Map<String, String>,
        dest: java.io.File,
        baseUrl: String,
        usedToken: String,
        session: String?,
    ): Long {
        val port = if (url.port == -1) 80 else url.port
        Socket().use { sock ->
            sock.connect(InetSocketAddress(url.host, port), remainingTimeoutMs(15000))
            sock.soTimeout = remainingTimeoutMs(120000)
            val path = if (url.file.isNullOrEmpty()) "/" else url.file
            val hdr = StringBuilder()
            headers.forEach { (k, v) -> hdr.append("$k: $v\r\n") }
            val hostHeader = if (url.port == -1) url.host else "${url.host}:${url.port}"
            val req = "GET $path HTTP/1.1\r\nHost: $hostHeader\r\nConnection: close\r\n$hdr\r\n"
            sock.getOutputStream().apply {
                write(req.toByteArray(Charsets.ISO_8859_1))
                flush()
            }
            val input = java.io.BufferedInputStream(sock.getInputStream())
            val head = HttpIo.readHead(input)
            val rotated = head.headers["x-luna-token-rotation"]?.trim().orEmpty()
            if (rotated.isNotEmpty()) observeRotationLocked(baseUrl, usedToken, rotated, session)
            if (head.code !in 200..299) {
                val text = input.readBytes().toString(Charsets.UTF_8)
                throw downloadFailed(head.code, text, session)
            }
            return dest.outputStream().use { HttpIo.copyBody(input, head, it) }
        }
    }

    private fun downloadFailed(code: Int, body: String, session: String?): ApiException {
        val server = try {
            JSONObject(body).optString("error").trim()
        } catch (_: Exception) {
            ""
        }
        val reason = try {
            JSONObject(body).optString("code").trim().takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
        val reuse = code == 401 && (
            server.contains("sign in again", ignoreCase = true) ||
                body.contains("sign in again", ignoreCase = true)
            )
        val stale = code == 401 && !sameSession(session)
        if (code == 401) notifyReconnect(session)
        val message = when {
            reuse -> REUSE_MESSAGE
            code == 401 -> badTokenMessage()
            code == 423 || reason == "drive_locked" -> DRIVE_LOCKED_MSG
            server.isNotBlank() -> server
            code == 403 -> "Luna won't let you read that file. Choose another copy."
            code == 404 -> "Luna can't find that file anymore."
            else -> "Luna couldn't download that file. Try again."
        }
        return ApiException(
            code,
            message,
            if (code == 423 || reason == "drive_locked") "drive_locked" else reason,
            reuse,
            stale,
            visibleSession(session),
        )
    }

    /**
     * Create a folder. With [isPrivate], only the person who makes it and the
     * people it is shared with can see it.
     */
    fun mkdir(baseUrl: String, token: String, driveId: String, path: String, isPrivate: Boolean = false) {
        val encId = java.net.URLEncoder.encode(driveId, Charsets.UTF_8.name()).replace("+", "%20")
        val body = JSONObject().apply {
            put("path", path)
            if (isPrivate) put("private", true)
        }
        try {
            post(baseUrl, "/api/v1/drives/$encId/files/mkdir", body.toString(), token)
        } catch (e: ApiException) {
            throw when {
                e.code == 401 -> e
                e.driveLocked -> ApiException(423, DRIVE_LOCKED_MSG, "drive_locked")
                e.code == 403 -> ApiException(
                    403,
                    "Luna won't create a folder here. Choose another folder.",
                )
                // A 409 is a taken name, or a drive that is being erased: Luna's code says which.
                e.code == 409 -> if (e.reason == "drive_erasing" && !e.message.isNullOrBlank()) {
                    ApiException(409, e.message!!, e.reason)
                } else {
                    ApiException(409, "A folder with this name is already here. Choose another name.")
                }
                e.code == 404 -> ApiException(404, "Luna can't find the parent folder. Tap Up one folder, then try again.")
                else -> ApiException(
                    e.code,
                    "Luna couldn't create that folder. Check the name, then try again.",
                )
            }
        }
    }

    /**
     * A file name part with the characters exFAT and FAT drives refuse
     * (`: * ? " < > | \`, plus control characters) swapped for `_`. Only those, so a
     * name that already worked keeps its letters.
     */
    fun safeNamePart(part: String): String =
        part.map { if (it in RESERVED_NAME_CHARS || it.isISOControl()) '_' else it }.joinToString("")

    private const val RESERVED_NAME_CHARS = ":*?\"<>|\\/"

    /** What to tell the person when [count] files were set aside, in Luna's own words. */
    fun refusedSummary(count: Int, why: String): String {
        val lead = if (count == 1) {
            "1 photo or video couldn't be saved to Luna and was skipped."
        } else {
            "$count photos and videos couldn't be saved to Luna and were skipped."
        }
        return "$lead $why".trim()
    }

    fun joinPath(vararg parts: String): String =
        parts.map { it.trim().trim('/') }.filter { it.isNotEmpty() }.joinToString("/")

    fun parentPath(path: String): String {
        val trimmed = path.trim().trim('/')
        if (trimmed.isEmpty()) return ""
        val slash = trimmed.lastIndexOf('/')
        return if (slash <= 0) "" else trimmed.substring(0, slash)
    }

    fun cancelUpload(baseUrl: String, token: String, uploadId: String) {
        val enc = java.net.URLEncoder.encode(uploadId, Charsets.UTF_8.name()).replace("+", "%20")
        val result = exchange(baseUrl, "/api/v1/uploads/$enc", "DELETE", token, null, null)
        if (result.code == 401) throw unauthorized(result)
    }

    /**
     * Prove we can save to this folder: start a 1-byte upload (the server
     * checks write access here) then cancel so nothing is written. It never
     * creates the folder: the person chose a folder that already exists.
     */
    fun probeWrite(baseUrl: String, token: String, driveId: String, destPath: String) {
        val probeName = "LunaWriteCheck_${java.util.UUID.randomUUID()}.jpg"
        val id = try {
            createUpload(baseUrl, token, driveId, destPath, probeName, 1)
        } catch (e: ApiException) {
            throw when {
                e.code == 401 -> e
                // A locked drive is a state, not a failed folder test.
                e.driveLocked -> ApiException(423, DRIVE_LOCKED_MSG, "drive_locked")
                e.code == 403 -> ApiException(
                    403,
                    "Luna won't save files in this folder. Choose another folder.",
                )
                e.code == 404 -> ApiException(
                    404,
                    "Luna can't find that folder anymore. Pick the folder again.",
                )
                else -> ApiException(
                    e.code,
                    "Luna couldn't test saving to that folder. Try again.",
                )
            }
        }
        try {
            cancelUpload(baseUrl, token, id)
        } catch (_: Exception) {
            // Cancel is cleanup. The write check already passed.
        }
    }

    fun describeError(error: Exception): String = when (error) {
        is ApiException -> error.message ?: badTokenMessage()
        is IncompatibleException -> error.message.orEmpty()
        is StaleSessionException -> "The sign-in changed. Try again."
        is java.io.IOException ->
            if (error.message == "timed out") {
                "Luna didn't answer in time. Check this phone's network connection and the drive on Luna's Files page, then try again."
            } else {
                "Luna couldn't be reached. Check the Luna address and this phone's network connection, then try again."
            }
        is IllegalStateException ->
            error.message
                ?: "This phone couldn't store the sign-in safely. Media backup can't start. Try signing in again."
        // Other exceptions carry developer text (JSON parse errors and the like),
        // never a sentence for a person.
        else -> "Something unexpected went wrong. Try again."
    }

    fun parseFiles(body: String): List<FileEntry> {
        val out = ArrayList<FileEntry>()
        for (obj in JsonFields.objects(body)) {
            val name = JsonFields.string(obj, "name").orEmpty()
            if (name.isEmpty()) continue
            val kind = JsonFields.string(obj, "kind").orEmpty().ifEmpty { "file" }
            out.add(
                FileEntry(
                    name = name,
                    kind = kind,
                    isPrivate = JsonFields.bool(obj, "private") == true,
                    inPrivate = JsonFields.bool(obj, "in_private") == true,
                    size = JsonFields.long(obj, "size") ?: 0L,
                    modified = JsonFields.long(obj, "modified") ?: 0L,
                ),
            )
        }
        return out
    }

    fun createUpload(baseUrl: String, token: String, driveId: String, destPath: String, name: String, size: Long): String {
        val body = JSONObject().apply {
            put("drive_id", driveId)
            put("path", destPath)
            put("name", name)
            put("size", size)
            put("on_conflict", "overwrite")
        }
        val json = try {
            post(baseUrl, "/api/v1/uploads", body.toString(), token)
        } catch (e: ApiException) {
            throw when {
                e.code == 401 -> e
                e.driveLocked -> ApiException(423, DRIVE_LOCKED_MSG, "drive_locked")
                e.code == 403 -> ApiException(
                    403,
                    "Luna won't save in this folder. Choose a folder you can save to in this app's Settings.",
                )
                else -> ApiException(
                    e.code,
                    e.message?.takeIf { it.isNotBlank() && it != genericError(e.code) }
                        ?: "Luna couldn't start the backup. Try again.",
                    e.reason,
                )
            }
        }
        return json.optString("upload_id").ifEmpty {
            throw ApiException(500, "Luna started the backup but sent an incomplete answer. Tap Back up now to try again.")
        }
    }

    fun putChunk(baseUrl: String, token: String, uploadId: String, start: Long, data: ByteArray, total: Long) {
        val extra = mapOf(
            "Content-Type" to "application/octet-stream",
            "Content-Range" to "bytes $start-${start + data.size - 1}/$total",
        )
        val result = exchange(baseUrl, "/api/v1/uploads/$uploadId", "PUT", token, data, extra)
        if (result.code !in 200..299) throw failureFor(result)
    }

    fun completeUpload(baseUrl: String, token: String, uploadId: String) {
        post(baseUrl, "/api/v1/uploads/$uploadId/complete?overwrite=1", "", token)
    }

    fun uploadStream(baseUrl: String, token: String, driveId: String, destPath: String, name: String, size: Long, stream: InputStream) {
        val uploadId = createUpload(baseUrl, token, driveId, destPath, name, size)
        val buf = ByteArray(CHUNK_SIZE)
        var start = 0L
        while (true) {
            val read = fill(stream, buf)
            if (read <= 0) break
            val chunk = if (read == buf.size) buf else buf.copyOf(read)
            putChunk(baseUrl, token, uploadId, start, chunk, size)
            start += read
        }
        completeUpload(baseUrl, token, uploadId)
    }

    /**
     * Reads until [buf] is full or the stream ends. A single read() may return less
     * (content providers often hand out 64 KiB at a time), which would send many
     * small chunks.
     */
    internal fun fill(stream: InputStream, buf: ByteArray): Int {
        var off = 0
        while (off < buf.size) {
            val n = stream.read(buf, off, buf.size - off)
            if (n < 0) break
            off += n
        }
        return off
    }

    private fun badTokenMessage() = REUSE_MESSAGE

    private fun badCodeMessage() =
        "That code didn't work. Choose Add a device in Luna -> Settings -> Devices for a new code."

    /** Shown when Luna's reply has no plain `error` sentence to pass on. */
    private fun genericError(code: Int) = "Luna answered with an error (code $code). Try again."

    private fun failureFor(result: HttpResult): ApiException {
        if (result.code == 401) return unauthorized(result)
        if (result.code == 423 || result.errorReason() == "drive_locked") return lockedResult()
        return ApiException(result.code, result.errorText(), result.errorReason())
    }

    /** The one 423 drive_locked answer for every API call. */
    private fun lockedResult(): ApiException = ApiException(423, DRIVE_LOCKED_MSG, "drive_locked")

    /**
     * Every 401 on an authenticated request means the saved credential is no
     * longer usable, so the app signs out and asks to reconnect; only the
     * message differs for a rotated-token reuse.
     */
    private fun unauthorized(result: HttpResult): ApiException {
        val server = result.serverError().orEmpty()
        val raw = String(result.body, Charsets.UTF_8)
        val reuse = server.contains("sign in again", ignoreCase = true) ||
            raw.contains("sign in again", ignoreCase = true)
        val stale = !sameSession(result.session)
        notifyReconnect(result.session)
        return ApiException(
            401,
            if (reuse) REUSE_MESSAGE else badTokenMessage(),
            result.errorReason(),
            reuse,
            stale,
            visibleSession(result.session),
        )
    }

    /** A 2xx `/auth/me` with a null body means the saved credential is gone. */
    private fun rejectedSession(session: String?): ApiException {
        val stale = !sameSession(session)
        notifyReconnect(session)
        return ApiException(
            401,
            badTokenMessage(),
            stale = stale,
            sessionNonce = visibleSession(session),
        )
    }

    /** The nonce of a live session; the stale sentinel never leaves this file. */
    private fun visibleSession(session: String?): String? =
        session?.takeIf { it != STALE_SESSION }

    /**
     * The session a request belongs to. Null when no session provider is
     * installed (unit tests); a sentinel when the session has ended or the
     * request carries an older credential, so its response is ignored.
     */
    private fun sessionFor(token: String?, usedToken: String?): String? {
        val provider = sessionNonce ?: return null
        val nonce = provider() ?: return STALE_SESSION
        if (token != null) {
            val active = activeToken?.invoke()
            if (active.isNullOrBlank() || usedToken != active) return STALE_SESSION
        }
        return nonce
    }

    private fun sameSession(session: String?): Boolean {
        if (session == STALE_SESSION) return false
        val provider = sessionNonce ?: return true
        return provider() == session
    }

    private fun notifyReconnect(session: String?) {
        if (!sameSession(session)) return
        onReconnectNeeded?.invoke(session)
    }

    private fun resolveTokenLocked(baseUrl: String, token: String): String {
        synchronized(rotationLock) {
            val map = rotations[baseUrl.trimEnd('/')] ?: return token
            var current = token
            val seen = HashSet<String>()
            while (seen.add(current)) {
                val next = map[current] ?: break
                current = next
            }
            return current
        }
    }

    private fun observeRotationLocked(baseUrl: String, usedToken: String, rotated: String, session: String?) {
        val next = rotated.trim()
        if (next.isEmpty() || next == usedToken) return
        synchronized(rotationLock) {
            if (!sameSession(session)) return
            val map = rotations.getOrPut(baseUrl.trimEnd('/')) { HashMap() }
            val oldKeys = map.entries.filter { it.value == usedToken }.map { it.key }
            for (key in oldKeys) map[key] = next
            map[usedToken] = next
        }
        onTokenRotated?.invoke(next, session)
    }

    private data class HttpResult(
        val code: Int,
        val body: ByteArray,
        val rotatedToken: String? = null,
        val session: String? = null,
    ) {
        /** Luna's raw `error` sentence when it sent its own JSON, else null. */
        fun serverError(): String? {
            val text = String(body, Charsets.UTF_8)
            val error = try { JSONObject(text).optString("error") } catch (_: Exception) { "" }
            return error.trim().takeIf { it.isNotEmpty() }
        }

        /** Luna's own `error` sentence, never a raw body (it may be HTML from a proxy). */
        fun errorText(): String = serverError() ?: LunaApi.genericError(code)

        /** Luna's `code` for the failure, when the body is Luna's own JSON. */
        fun errorReason(): String? =
            JsonFields.string(String(body, Charsets.UTF_8), "code")?.takeIf { it.isNotBlank() }
    }

    private fun exchange(
        baseUrl: String,
        path: String,
        method: String,
        token: String?,
        body: ByteArray?,
        extraHeaders: Map<String, String>?,
        persistRotation: Boolean = true,
        sessionBound: Boolean = true,
    ): HttpResult = synchronized(requestLock) {
        val usedToken = token?.let { resolveTokenLocked(baseUrl, it) }
        val session = if (sessionBound) sessionFor(token, usedToken) else null
        if (token != null && session == STALE_SESSION) throw StaleSessionException()
        val url = URL(baseUrl.trimEnd('/') + path)
        val headers = linkedMapOf(
            "Accept" to "application/json",
        )
        if (usedToken != null) headers["Authorization"] = "Bearer $usedToken"
        extraHeaders?.forEach { (k, v) -> headers[k] = v }
        val raw = if (url.protocol == "http" && PrivateLan.allowsCleartext(url.host)) {
            socketHttp(url, method, headers, body)
        } else {
            val conn = url.openConnection() as HttpURLConnection
            try {
                conn.connectTimeout = remainingTimeoutMs(15000)
                conn.readTimeout = remainingTimeoutMs(60000)
                conn.requestMethod = method
                headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
                if (body != null) {
                    conn.doOutput = true
                    conn.setFixedLengthStreamingMode(body.size)
                    conn.outputStream.use { it.write(body) }
                }
                val code = conn.responseCode
                val rotated = conn.getHeaderField(ROTATE_RESPONSE_HEADER)?.trim()?.takeIf { it.isNotEmpty() }
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                // Reading the body to the end and closing it hands the connection back
                // to the keep-alive pool, so the next chunk skips a new TLS handshake.
                val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
                HttpResult(code, bytes, rotated)
            } catch (e: Exception) {
                // A half-read connection must not go back to the pool.
                conn.disconnect()
                throw e
            }
        }
        val result = raw.copy(session = session)
        val rotated = result.rotatedToken?.trim()?.takeIf { it.isNotEmpty() }
        if (rotated != null && usedToken != null && persistRotation) {
            observeRotationLocked(baseUrl, usedToken, rotated, session)
        }
        result.copy(rotatedToken = rotated)
    }

    private fun socketHttp(
        url: URL,
        method: String,
        headers: Map<String, String>,
        body: ByteArray?,
    ): HttpResult {
        val port = if (url.port == -1) 80 else url.port
        Socket().use { sock ->
            sock.connect(InetSocketAddress(url.host, port), remainingTimeoutMs(15000))
            sock.soTimeout = remainingTimeoutMs(15000)
            val path = if (url.file.isNullOrEmpty()) "/" else url.file
            val hdr = StringBuilder()
            headers.forEach { (k, v) -> hdr.append("$k: $v\r\n") }
            if (body != null) hdr.append("Content-Length: ${body.size}\r\n")
            val hostHeader = if (url.port == -1) url.host else "${url.host}:${url.port}"
            val req = "$method $path HTTP/1.1\r\nHost: $hostHeader\r\nConnection: close\r\n$hdr\r\n"
            val out = sock.getOutputStream()
            out.write(req.toByteArray(Charsets.ISO_8859_1))
            if (body != null) out.write(body)
            out.flush()
            // Buffered: the header parser reads one byte at a time. The same stream
            // reads the body, so nothing buffered past the headers is lost.
            val parsed = HttpIo.readResponse(java.io.BufferedInputStream(sock.getInputStream()))
            val rotated = parsed.headers["x-luna-token-rotation"]?.trim()?.takeIf { it.isNotEmpty() }
            return HttpResult(parsed.code, parsed.body, rotated)
        }
    }

    private fun post(
        baseUrl: String,
        path: String,
        body: String,
        bearer: String?,
    ): JSONObject {
        val bytes = if (body.isEmpty()) null else body.toByteArray(Charsets.UTF_8)
        val extra = mapOf("Content-Type" to "application/json")
        val result = exchange(baseUrl, path, "POST", bearer, bytes, extra)
        if (result.code !in 200..299) throw failureFor(result)
        val text = String(result.body, Charsets.UTF_8)
        return if (text.isBlank()) JSONObject() else JSONObject(text)
    }
}
