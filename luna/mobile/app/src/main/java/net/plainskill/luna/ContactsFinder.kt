package net.plainskill.luna

import android.content.Context

/** A `contacts.vcf` on Luna, with whatever its sidecar could tell us. */
data class ContactsCopy(
    val driveId: String,
    val driveLabel: String,
    val folder: String,
    val vcfPath: String,
    /** Null for a bare vCard copied into Luna by hand. */
    val sidecar: ContactsSidecar?,
    /** Unix seconds; used when there is no sidecar. */
    val modified: Long,
    val isPrivate: Boolean,
    /** The listing's size, used when the sidecar has none. */
    val fileBytes: Long = 0L,
) {
    val device: String get() = sidecar?.device ?: "Unknown phone"
    val contacts: Int? get() = sidecar?.contacts
    val bytes: Long get() = sidecar?.bytes ?: fileBytes
    val whenAt: Long get() = sidecar?.exportedAt ?: modified

    fun toJson(): String = org.json.JSONObject().apply {
        put("drive_id", driveId)
        put("drive_label", driveLabel)
        put("folder", folder)
        put("vcf_path", vcfPath)
        put("modified", modified)
        put("private", isPrivate)
        put("file_bytes", fileBytes)
        if (sidecar != null) put("sidecar", org.json.JSONObject(sidecar.toJson()))
    }.toString()

    companion object {
        fun fromJson(text: String): ContactsCopy? {
            val json = try {
                org.json.JSONObject(text)
            } catch (_: Exception) {
                return null
            }
            val driveId = json.optString("drive_id").ifEmpty { return null }
            val vcfPath = json.optString("vcf_path").ifEmpty { return null }
            val sidecar = json.optJSONObject("sidecar")?.toString()?.let { ContactsSidecar.parse(it) }
            return ContactsCopy(
                driveId = driveId,
                driveLabel = json.optString("drive_label"),
                folder = json.optString("folder"),
                vcfPath = vcfPath,
                sidecar = sidecar,
                modified = json.optLong("modified"),
                isPrivate = json.optBoolean("private"),
                fileBytes = json.optLong("file_bytes"),
            )
        }
    }
}

/**
 * Finds restore copies. Search is access-checked and private-aware, so the
 * finder only sees copies the signed-in person can read. A folder picked by
 * hand is the fallback, and accepts a bare `contacts.vcf`.
 */
object ContactsFinder {

    fun find(context: Context): List<ContactsCopy> {
        val baseUrl = BackupPrefs.baseUrl(context)
            ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
        val token = BackupPrefs.token(context)
            ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
        val hits = LunaApi.withDeadline(SEARCH_DEADLINE_MS) {
            LunaApi.search(baseUrl, token, ContactsSidecar.VCARD_NAME, limit = 20)
        }
        if (hits.isEmpty()) return emptyList()
        val drives = runCatching { LunaApi.listDrives(baseUrl, token) }.getOrDefault(emptyList())
        val labels = drives.associate { it.id to it.label }
        val copies = LinkedHashMap<String, ContactsCopy>()
        for (hit in hits) {
            if (!hit.name.equals(ContactsSidecar.VCARD_NAME, ignoreCase = true)) continue
            val folder = hit.parent
            val key = "${hit.driveId}|$folder"
            if (key in copies) continue
            // One unreadable sidecar shouldn't hide the other copies.
            val sidecar = runCatching { sidecar(baseUrl, token, hit.driveId, folder) }.getOrNull()
                ?: continue
            copies[key] = ContactsCopy(
                driveId = hit.driveId,
                driveLabel = labels[hit.driveId].orEmpty(),
                folder = folder,
                vcfPath = hit.path,
                sidecar = sidecar,
                modified = hit.modified,
                isPrivate = hit.isPrivate || hit.inPrivate,
                fileBytes = hit.size,
            )
        }
        return copies.values.sortedByDescending { it.whenAt }
    }

    /** Reads one folder, for the picker or a configured destination. */
    fun inFolder(context: Context, driveId: String, driveLabel: String, folder: String): ContactsCopy? {
        val baseUrl = BackupPrefs.baseUrl(context)
            ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
        val token = BackupPrefs.token(context)
            ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
        val entries = LunaApi.listFiles(baseUrl, token, driveId, folder)
        val vcard = entries.firstOrNull {
            !it.isDir && it.name.equals(ContactsSidecar.VCARD_NAME, ignoreCase = true)
        } ?: return null
        return ContactsCopy(
            driveId = driveId,
            driveLabel = driveLabel,
            folder = folder.trim().trim('/'),
            vcfPath = LunaApi.joinPath(folder, vcard.name),
            sidecar = sidecar(baseUrl, token, driveId, folder),
            modified = vcard.modified,
            isPrivate = vcard.isPrivate || vcard.inPrivate,
            fileBytes = vcard.size,
        )
    }

    /**
     * The sidecar beside a copy: null when the copy has none (404), but a
     * temporary failure is thrown so the page can say it couldn't read it
     * instead of offering an unverified restore.
     */
    fun sidecar(baseUrl: String, token: String, driveId: String, folder: String): ContactsSidecar? {
        return try {
            ContactsSidecar.parse(
                LunaApi.contentText(
                    baseUrl,
                    token,
                    driveId,
                    LunaApi.joinPath(folder, ContactsSidecar.FILE_NAME),
                ),
            )
        } catch (e: LunaApi.ApiException) {
            if (e.code == 404) null else throw e
        }
    }

    private const val SEARCH_DEADLINE_MS = 20_000L
}
