package net.plainskill.luna

import org.json.JSONObject
import java.time.Instant

/**
 * The small JSON file saved beside `contacts.vcf`. It records only the device
 * name, counts and hashes, never contact data.
 */
data class ContactsSidecar(
    val schema: Int,
    val app: String,
    val device: String,
    /** Unix seconds. */
    val exportedAt: Long,
    val contacts: Int,
    val bytes: Long,
    val sha256: String,
    val photos: Boolean,
) {
    fun toJson(): String = JSONObject().apply {
        put("schema", schema)
        put("app", app)
        put("device", device)
        put("exported_at", Instant.ofEpochSecond(exportedAt).toString())
        put("contacts", contacts)
        put("bytes", bytes)
        put("sha256", sha256)
        put("photos", photos)
    }.toString()

    companion object {
        const val SCHEMA = 1
        const val FILE_NAME = "contacts.json"
        const val VCARD_NAME = "contacts.vcf"

        /** Null when the file is missing, the schema is unknown, or a field is unusable. */
        fun parse(text: String): ContactsSidecar? {
            val json = try {
                JSONObject(text)
            } catch (_: Exception) {
                return null
            }
            val schema = json.optInt("schema", -1)
            if (schema != SCHEMA) return null
            val device = json.optString("device").trim().ifEmpty { return null }
            val sha = json.optString("sha256").trim()
            if (!sha.matches(Regex("[0-9a-fA-F]{64}"))) return null
            val frozen = json.optString("exported_at").trim().ifEmpty { return null }
            val exportedAt = try {
                Instant.parse(frozen).epochSecond
            } catch (_: Exception) {
                return null
            }
            val contacts = json.optInt("contacts", -1)
            val bytes = json.optLong("bytes", -1L)
            if (contacts < 0 || bytes < 0) return null
            return ContactsSidecar(
                schema = schema,
                app = json.optString("app"),
                device = device,
                exportedAt = exportedAt,
                contacts = contacts,
                bytes = bytes,
                sha256 = sha.lowercase(),
                photos = json.optBoolean("photos", false),
            )
        }
    }
}
