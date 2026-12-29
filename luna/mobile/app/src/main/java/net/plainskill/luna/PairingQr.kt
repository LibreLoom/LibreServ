package net.plainskill.luna

import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Phone pairing payload shared with Luna web. The QR (or a `luna://pair`
 * handoff) carries the Luna address and the sign-in code so the login screen
 * can connect.
 */
data class Pairing(val url: String, val code: String)

object PairingQr {
    fun encode(url: String, code: String): String {
        val cleanUrl = trimUrl(url) ?: url.trim().trimEnd('/')
        val cleanCode = code.trim()
        return "luna://pair?url=${enc(cleanUrl)}&token=${enc(cleanCode)}"
    }

    /** True when [raw] is a `luna://pair` or `luna:pair` URI with the pairing authority. */
    fun isPairUri(raw: String?): Boolean = splitUri(raw?.trim().orEmpty()) != null

    /** Add a code that arrived outside the URI, unless the URI already carries one. */
    fun attachToken(raw: String?, token: String?): String? {
        if (raw == null || token.isNullOrBlank() || !isPairUri(raw)) return raw
        if (hasParam(raw, "token")) return raw
        val sep = if (raw.contains('?')) "&" else "?"
        return "$raw${sep}token=${enc(token)}"
    }

    fun decode(raw: String?): Pairing? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        if (text.startsWith("{")) {
            val url = trimUrl(JsonFields.string(text, "url") ?: "") ?: return null
            val code = (JsonFields.string(text, "token") ?: "").trim()
            return if (url.isEmpty() || code.isEmpty()) null else Pairing(url, code)
        }
        val query = splitUri(text)?.query ?: return null
        if (query.isEmpty()) return null
        val params = linkedMapOf<String, String>()
        for (part in query.split('&')) {
            val eq = part.indexOf('=')
            if (eq <= 0) continue
            val key = dec(part.substring(0, eq)) ?: return null
            val value = dec(part.substring(eq + 1)) ?: return null
            params[key] = value
        }
        val url = trimUrl(params["url"] ?: "") ?: return null
        val code = (params["token"] ?: "").trim()
        if (url.isEmpty() || code.isEmpty()) return null
        return Pairing(url, code)
    }

    private fun hasParam(raw: String, key: String): Boolean {
        val query = raw.substringAfter('?', "")
        if (query.isEmpty()) return false
        return query.split('&').any { part ->
            val eq = part.indexOf('=')
            eq > 0 && dec(part.substring(0, eq)) == key
        }
    }

    /**
     * Splits `luna://pair?...` (authority exactly `pair`, like Luna Desktop) and
     * the opaque `luna:pair?...` form the browser URI parser accepts. Returns
     * null for prefix hosts such as `luna://pairing` or other schemes.
     */
    private fun splitUri(text: String): RawUri? {
        if (text.isEmpty()) return null
        val rest: String
        val opaque: Boolean
        when {
            text.regionMatches(0, "luna://", 0, 7, ignoreCase = true) -> {
                rest = text.substring(7)
                opaque = false
            }
            text.regionMatches(0, "luna:", 0, 5, ignoreCase = true) -> {
                rest = text.substring(5)
                opaque = true
            }
            else -> return null
        }
        val q = rest.indexOf('?')
        val head = if (q >= 0) rest.substring(0, q) else rest
        val query = if (q >= 0) rest.substring(q + 1) else ""
        val name = if (opaque) {
            head.trimEnd('/').lowercase()
        } else {
            head.trimEnd('/').split('/').firstOrNull().orEmpty().lowercase()
        }
        if (name != "pair") return null
        return RawUri(query)
    }

    private data class RawUri(val query: String)

    private fun trimUrl(url: String): String? = LunaUrl.normalize(url)

    private fun enc(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")

    /** A malformed escape such as `%ZZ` throws; treat that payload as invalid. */
    private fun dec(value: String): String? =
        try {
            URLDecoder.decode(value, StandardCharsets.UTF_8.name())
        } catch (e: IllegalArgumentException) {
            null
        }
}
