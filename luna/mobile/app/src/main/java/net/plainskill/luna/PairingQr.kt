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
        val cleanUrl = trimUrl(url)
        val cleanCode = code.trim()
        return "luna://pair?url=${enc(cleanUrl)}&token=${enc(cleanCode)}"
    }

    fun decode(raw: String?): Pairing? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        if (text.startsWith("{")) {
            val url = trimUrl(JsonFields.string(text, "url") ?: "")
            val code = (JsonFields.string(text, "token") ?: "").trim()
            return if (url.isEmpty() || code.isEmpty()) null else Pairing(url, code)
        }
        val lower = text.lowercase()
        if (!lower.startsWith("luna://pair") && !lower.startsWith("luna:pair")) {
            return null
        }
        val query = text.substringAfter('?', "")
        if (query.isEmpty()) return null
        val params = linkedMapOf<String, String>()
        for (part in query.split('&')) {
            val eq = part.indexOf('=')
            if (eq <= 0) continue
            val key = dec(part.substring(0, eq)) ?: return null
            val value = dec(part.substring(eq + 1)) ?: return null
            params[key] = value
        }
        val url = trimUrl(params["url"] ?: "")
        val code = (params["token"] ?: "").trim()
        if (url.isEmpty() || code.isEmpty()) return null
        return Pairing(url, code)
    }

    private fun trimUrl(url: String): String =
        LunaUrl.normalize(url) ?: url.trim().trimEnd('/')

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
