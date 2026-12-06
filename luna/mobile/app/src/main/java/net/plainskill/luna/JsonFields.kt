package net.plainskill.luna

/**
 * Tiny JSON field reader for Luna's flat objects. Host JVM unit tests cannot
 * use Android's stubbed `org.json.JSONObject` (it throws at runtime).
 */
internal object JsonFields {
    fun string(json: String, key: String): String? {
        val pattern = Regex("\"${Regex.escape(key)}\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"")
        val raw = pattern.find(json)?.groupValues?.get(1) ?: return null
        return raw.replace("\\\"", "\"").replace("\\\\", "\\")
    }

    /** A whole-number field, or null if absent or not a plain integer. */
    fun int(json: String, key: String): Int? {
        val pattern = Regex("\"${Regex.escape(key)}\"\\s*:\\s*(\\d{1,9})\\s*(?:[,}]|$)")
        return pattern.find(json)?.groupValues?.get(1)?.toIntOrNull()
    }

    /** A whole-number field that may exceed Int (sizes and Unix timestamps). */
    fun long(json: String, key: String): Long? {
        val pattern = Regex("\"${Regex.escape(key)}\"\\s*:\\s*(\\d{1,18})\\s*(?:[,}]|$)")
        return pattern.find(json)?.groupValues?.get(1)?.toLongOrNull()
    }

    /** A true/false field, or null if absent or not a boolean. */
    fun bool(json: String, key: String): Boolean? {
        val pattern = Regex("\"${Regex.escape(key)}\"\\s*:\\s*(true|false)\\b")
        return pattern.find(json)?.groupValues?.get(1)?.toBooleanStrictOrNull()
    }

    fun objects(arrayJson: String): List<String> {
        val out = ArrayList<String>()
        val s = arrayJson
        var i = 0
        while (i < s.length) {
            if (s[i] == '{') {
                var depth = 0
                val start = i
                while (i < s.length) {
                    if (s[i] == '{') depth++
                    if (s[i] == '}') {
                        depth--
                        if (depth == 0) {
                            out.add(s.substring(start, i + 1))
                            break
                        }
                    }
                    i++
                }
            }
            i++
        }
        return out
    }
}
