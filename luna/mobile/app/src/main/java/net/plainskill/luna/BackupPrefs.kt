package net.plainskill.luna

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID

/** The two independent backups. Each owns its target, switches and status. */
enum class BackupFeature(val key: String) {
    MEDIA("media"),
    CONTACTS("contacts"),
}

/** Where one feature saves on Luna. */
data class BackupTarget(
    val driveId: String,
    val driveLabel: String,
    val folder: String,
    val isPrivate: Boolean,
) {
    val folderLabel: String get() = folder.ifEmpty { "Drive root" }

    fun toJson(): String = org.json.JSONObject().apply {
        put("drive_id", driveId)
        put("drive_label", driveLabel)
        put("folder", folder)
        put("private", isPrivate)
    }.toString()

    companion object {
        fun fromJson(text: String): BackupTarget? {
            val json = try {
                org.json.JSONObject(text)
            } catch (_: Exception) {
                return null
            }
            val driveId = json.optString("drive_id").ifEmpty { return null }
            return BackupTarget(
                driveId = driveId,
                driveLabel = json.optString("drive_label"),
                folder = json.optString("folder"),
                isPrivate = json.optBoolean("private"),
            )
        }
    }
}

object BackupPrefs {
    private const val NAME = "luna_backup"
    const val DEFAULT_FOLDER = ""

    /**
     * The bearer token grants access to the user's files, so it is stored
     * encrypted at rest (Android Keystore-backed). If encryption is
     * unavailable we fail closed — never fall back to a plaintext file.
     */
    private fun prefs(context: Context): SharedPreferences? {
        cached?.let { return it }
        return synchronized(this) {
            // Opening the encrypted store loads a Keystore key and is slow, so
            // do it once. The screens read settings every second.
            cached ?: storeFactory(context.applicationContext)?.also {
                migrate(it)
                cached = it
            }
        }
    }

    @Volatile
    private var cached: SharedPreferences? = null

    /**
     * Where the values live. Production uses the encrypted store; unit tests
     * swap in a plain one (there is no Keystore on the JVM).
     */
    internal var storeFactory: (Context) -> SharedPreferences? = { encryptedPrefs(it) }
        set(value) {
            field = value
            cached = null
        }

    private fun encryptedPrefs(context: Context): SharedPreferences? {
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Installs from before contacts existed used flat keys and one
     * `setup_complete` flag. Move them under `media.*` once. An install that
     * had finished setup is treated as having run the wizard, with media on.
     */
    private fun migrate(p: SharedPreferences) {
        if (p.getBoolean("prefs_v2", false)) return
        val hadSetup = p.getBoolean("setup_complete", false)
        val hadDrive = p.contains("media.drive_id") ||
            (p.contains("drive_id") && !p.getString("drive_id", null).isNullOrBlank())
        val edit = p.edit()
        if (p.contains("drive_id") && !p.contains("media.drive_id")) {
            edit.putString("media.drive_id", p.getString("drive_id", null))
            edit.putString("media.drive_label", p.getString("drive_label", null))
            edit.putString("media.folder", p.getString("folder_prefix", DEFAULT_FOLDER))
        }
        if (!p.contains("media.require_unmetered")) {
            edit.putBoolean("media.require_unmetered", p.getBoolean("require_unmetered", true))
        }
        if (!p.contains("media.require_charging")) {
            edit.putBoolean("media.require_charging", p.getBoolean("require_charging", true))
        }
        if (!p.contains("media.enabled")) {
            edit.putBoolean("media.enabled", p.getBoolean("backup_enabled", true))
        }
        if (!p.contains("media.last_backup_at")) {
            edit.putLong("media.last_backup_at", p.getLong("last_upload_completed_at", 0L))
        }
        if (hadSetup) {
            edit.putBoolean("wizard_done", true)
            // Old setup always saved a drive; without one, show media setup.
            edit.putBoolean("media.configured", hadDrive)
        }
        edit.putBoolean("prefs_v2", true).apply()
    }

    fun token(context: Context): String? = prefs(context)?.getString("token", null)

    /** Changes on every sign-in and sign-out, so late responses cannot touch a newer session. */
    fun sessionNonce(context: Context): String? {
        val p = prefs(context) ?: return null
        val existing = p.getString("session_nonce", null)
        if (!existing.isNullOrBlank()) return existing
        return synchronized(sessionLock) {
            val current = p.getString("session_nonce", null)
            if (!current.isNullOrBlank()) return@synchronized current
            // Upgraded installs signed in before nonces existed: seed one once
            // so their saved token still counts as a live session.
            if (p.getString("token", null).isNullOrBlank()) return@synchronized null
            val created = UUID.randomUUID().toString()
            if (p.edit().putString("session_nonce", created).commit()) created else null
        }
    }

    /**
     * Swap the credential in place after a rotation, keeping setup and sign-in
     * state. The token and timestamp are written in one synchronous commit so a
     * process kill can't leave the old credential behind as the only one saved.
     * Returns false when the session ended or another sign-in replaced it.
     */
    fun saveRotatedToken(
        context: Context,
        token: String,
        at: Long = System.currentTimeMillis(),
        expectedNonce: String? = sessionNonce(context),
    ): Boolean {
        if (token.isBlank()) return false
        return synchronized(sessionLock) {
            val p = prefs(context) ?: return@synchronized false
            val current = p.getString("token", null)
            if (current.isNullOrBlank()) return@synchronized false
            if (p.getString("session_nonce", null) != expectedNonce) return@synchronized false
            p.edit()
                .putString("token", token)
                .putLong("token_rotated_at", at)
                .commit()
        }
    }

    /** When this phone last received a fresh credential (or finished sign-in). */
    fun tokenRotatedAt(context: Context): Long =
        prefs(context)?.getLong("token_rotated_at", 0L) ?: 0L

    /** The last sign-in was rejected as already rotated; the app asks to sign in again. */
    fun needsReconnect(context: Context): Boolean =
        prefs(context)?.getBoolean("needs_reconnect", false) ?: false

    fun setNeedsReconnect(context: Context, needs: Boolean) {
        prefs(context)?.edit()?.putBoolean("needs_reconnect", needs)?.apply()
    }

    fun username(context: Context): String? = prefs(context)?.getString("username", null)

    /** What the app shows for this person; the username when none is saved. */
    fun displayName(context: Context): String? =
        prefs(context)?.getString("display_name", null)?.takeIf { it.isNotBlank() }
            ?: username(context)
    fun baseUrl(context: Context): String? = prefs(context)?.getString("base_url", null)

    /** The onboarding wizard ran; each feature still owns its setup state. */
    fun wizardDone(context: Context): Boolean =
        prefs(context)?.getBoolean("wizard_done", false) ?: false

    fun setupComplete(context: Context): Boolean = wizardDone(context)

    fun askedBattery(context: Context): Boolean =
        prefs(context)?.getBoolean("asked_battery", false) ?: false
    fun askedMediaExtras(context: Context): Boolean =
        prefs(context)?.getBoolean("asked_media_extras", false) ?: false
    fun setAskedMediaExtras(context: Context, asked: Boolean) {
        prefs(context)?.edit()?.putBoolean("asked_media_extras", asked)?.apply()
    }

    fun signedIn(context: Context): Boolean = !token(context).isNullOrBlank()

    fun saveSession(
        context: Context,
        baseUrl: String,
        token: String,
        username: String,
        driveId: String? = null,
        driveLabel: String? = null,
        displayName: String = username,
    ) {
        BackupProgress.clear()
        synchronized(sessionLock) {
            val p = prefs(context)
                ?: throw IllegalStateException("This phone couldn't store the sign-in safely. Media backup can't start.")
            val editor = p.edit()
                .putString("base_url", baseUrl)
                .putString("token", token)
                .putString("session_nonce", UUID.randomUUID().toString())
                .putString("username", username)
                .putString("display_name", displayName.ifBlank { username })
                .putBoolean("needs_reconnect", false)
                .putLong("token_rotated_at", System.currentTimeMillis())
                .putBoolean("wizard_done", false)
                // Signing in starts setup again, but the old folder is a useful
                // first choice on the drive screen.
                .putBoolean("media.configured", false)
                .putBoolean("contacts.configured", false)
                .putBoolean("media.enabled", true)
                .putBoolean("contacts.enabled", true)
                .putLong("media.last_backup_at", 0L)
                .putLong("contacts.last_backup_at", 0L)
                .remove("contacts.fingerprint")
                .remove("contacts.last_export_at")
                .remove("contacts.upload_hash")
                .remove("contacts.restoring_at")
            if (driveId != null) editor.putString("media.drive_id", driveId)
            if (driveLabel != null) editor.putString("media.drive_label", driveLabel)
            if (!editor.commit()) {
                throw IllegalStateException("This phone couldn't store the sign-in safely. Media backup can't start.")
            }
        }
        LunaApi.clearRotations()
    }

    fun setDisplayName(context: Context, displayName: String) {
        prefs(context)?.edit()?.putString("display_name", displayName)?.apply()
    }

    // ----- Per-feature state -------------------------------------------------

    fun configured(context: Context, feature: BackupFeature): Boolean =
        prefs(context)?.getBoolean("${feature.key}.configured", false) ?: false

    fun enabled(context: Context, feature: BackupFeature): Boolean =
        prefs(context)?.getBoolean("${feature.key}.enabled", true) ?: true

    fun setConfigured(context: Context, feature: BackupFeature, configured: Boolean) {
        prefs(context)?.edit()?.putBoolean("${feature.key}.configured", configured)?.apply()
    }

    fun setEnabled(context: Context, feature: BackupFeature, enabled: Boolean) {
        prefs(context)?.edit()?.putBoolean("${feature.key}.enabled", enabled)?.apply()
    }

    fun target(context: Context, feature: BackupFeature): BackupTarget? {
        val p = prefs(context) ?: return null
        val driveId = p.getString("${feature.key}.drive_id", null)?.takeIf { it.isNotBlank() } ?: return null
        return BackupTarget(
            driveId = driveId,
            driveLabel = p.getString("${feature.key}.drive_label", null).orEmpty(),
            folder = p.getString("${feature.key}.folder", DEFAULT_FOLDER).orEmpty().trim().trim('/'),
            isPrivate = p.getBoolean("${feature.key}.private", false),
        )
    }

    fun setTarget(context: Context, feature: BackupFeature, target: BackupTarget, enabled: Boolean = true) {
        val p = prefs(context) ?: return
        val folder = target.folder.trim().trim('/')
        // A new contacts destination needs a full export: skipping by the old
        // fingerprint or byte hash would leave the new folder without a copy.
        val moved = feature == BackupFeature.CONTACTS &&
            (p.getString("contacts.drive_id", null) != target.driveId ||
                p.getString("contacts.folder", null)?.trim()?.trim('/') != folder)
        val edit = p.edit()
            .putString("${feature.key}.drive_id", target.driveId)
            .putString("${feature.key}.drive_label", target.driveLabel)
            .putString("${feature.key}.folder", folder)
            .putBoolean("${feature.key}.private", target.isPrivate)
            .putBoolean("${feature.key}.configured", true)
            .putBoolean("${feature.key}.enabled", enabled)
        if (moved) {
            edit.remove("contacts.fingerprint")
                .remove("contacts.last_export_at")
                .remove("contacts.upload_hash")
        }
        edit.apply()
    }

    fun setFolder(context: Context, feature: BackupFeature, folder: String) {
        prefs(context)?.edit()?.putString("${feature.key}.folder", folder.trim().trim('/'))?.apply()
    }

    fun setPrivate(context: Context, feature: BackupFeature, isPrivate: Boolean) {
        prefs(context)?.edit()?.putBoolean("${feature.key}.private", isPrivate)?.apply()
    }

    fun requireUnmetered(context: Context, feature: BackupFeature): Boolean =
        prefs(context)?.getBoolean("${feature.key}.require_unmetered", true) ?: true

    fun requireCharging(context: Context, feature: BackupFeature): Boolean =
        prefs(context)?.getBoolean(
            "${feature.key}.require_charging",
            // Contacts change rarely and the file is small next to a photo
            // library, so charging is not required by default.
            feature == BackupFeature.MEDIA,
        ) ?: (feature == BackupFeature.MEDIA)

    fun setRequireUnmetered(context: Context, feature: BackupFeature, value: Boolean) {
        prefs(context)?.edit()?.putBoolean("${feature.key}.require_unmetered", value)?.apply()
    }

    fun setRequireCharging(context: Context, feature: BackupFeature, value: Boolean) {
        prefs(context)?.edit()?.putBoolean("${feature.key}.require_charging", value)?.apply()
    }

    fun lastBackupAt(context: Context, feature: BackupFeature): Long =
        prefs(context)?.getLong("${feature.key}.last_backup_at", 0L) ?: 0L

    fun markBackedUp(context: Context, feature: BackupFeature, time: Long = System.currentTimeMillis()) {
        prefs(context)?.edit()?.putLong("${feature.key}.last_backup_at", time)?.apply()
    }

    fun destinationLabel(context: Context, feature: BackupFeature): String {
        val target = target(context, feature)
        val drive = target?.driveLabel?.ifBlank { null } ?: "Drive"
        val folder = target?.folder.orEmpty()
        return if (folder.isEmpty()) "$drive · Drive root" else "$drive · $folder"
    }

    // ----- Contacts change detection ----------------------------------------

    /** Hash of the phone's contact rows, or null when the provider has no timestamps. */
    fun contactsFingerprint(context: Context): String? =
        prefs(context)?.getString("contacts.fingerprint", null)
    fun contactsLastExportAt(context: Context): Long =
        prefs(context)?.getLong("contacts.last_export_at", 0L) ?: 0L
    fun contactsUploadHash(context: Context): String? =
        prefs(context)?.getString("contacts.upload_hash", null)

    fun markContactsExported(context: Context, fingerprint: String?, exportAt: Long) {
        prefs(context)?.edit()?.apply {
            if (fingerprint == null) remove("contacts.fingerprint") else putString("contacts.fingerprint", fingerprint)
            putLong("contacts.last_export_at", exportAt)
        }?.apply()
    }

    fun markContactsUploaded(context: Context, hash: String, at: Long) {
        prefs(context)?.edit()
            ?.putString("contacts.upload_hash", hash)
            ?.putLong("contacts.last_backup_at", at)
            ?.apply()
    }

    /** True while a restore writes, so the backup worker stands down (and survives a crash). */
    fun contactsRestoring(context: Context): Boolean {
        val at = prefs(context)?.getLong("contacts.restoring_at", 0L) ?: 0L
        // A crash leaves the marker behind; an hour is far longer than any
        // batch should take, and stale markers must not stop backups forever.
        return at > 0L && System.currentTimeMillis() - at < RESTORING_TTL_MS
    }

    fun setContactsRestoring(context: Context, restoring: Boolean) {
        prefs(context)?.edit()
            ?.putLong("contacts.restoring_at", if (restoring) System.currentTimeMillis() else 0L)
            ?.apply()
    }

    private const val RESTORING_TTL_MS = 60 * 60 * 1000L

    // ----- Media compatibility ----------------------------------------------

    fun setWizardDone(context: Context, done: Boolean) {
        prefs(context)?.edit()?.putBoolean("wizard_done", done)?.apply()
    }

    /** Legacy single-feature setup: "done" also meant media was configured. */
    fun setSetupComplete(context: Context, complete: Boolean) {
        setWizardDone(context, complete)
        // An install that predates per-feature state: setup meant media was
        // set up, whether or not a drive was recorded in the test.
        setConfigured(context, BackupFeature.MEDIA, complete)
    }

    fun backupEnabled(context: Context): Boolean = enabled(context, BackupFeature.MEDIA)
    fun setBackupEnabled(context: Context, enabled: Boolean) = setEnabled(context, BackupFeature.MEDIA, enabled)

    fun driveId(context: Context): String? = target(context, BackupFeature.MEDIA)?.driveId
    fun driveLabel(context: Context): String? = target(context, BackupFeature.MEDIA)?.driveLabel
    fun folderPrefix(context: Context): String =
        prefs(context)?.getString("media.folder", DEFAULT_FOLDER)?.trim()?.trim('/') ?: DEFAULT_FOLDER

    fun requireUnmetered(context: Context): Boolean = requireUnmetered(context, BackupFeature.MEDIA)
    fun requireCharging(context: Context): Boolean = requireCharging(context, BackupFeature.MEDIA)
    fun setRequireUnmetered(context: Context, value: Boolean) = setRequireUnmetered(context, BackupFeature.MEDIA, value)
    fun setRequireCharging(context: Context, value: Boolean) = setRequireCharging(context, BackupFeature.MEDIA, value)

    /** Legacy single-value setters: they choose where media goes without touching "configured". */
    fun setDrive(context: Context, id: String, label: String) {
        prefs(context)?.edit()
            ?.putString("media.drive_id", id)
            ?.putString("media.drive_label", label)
            ?.apply()
    }

    fun setFolderPrefix(context: Context, folder: String) {
        prefs(context)?.edit()?.putString("media.folder", folder.trim().trim('/'))?.apply()
    }

    fun lastBackupAt(context: Context): Long = lastBackupAt(context, BackupFeature.MEDIA)
    fun markBackedUp(context: Context, time: Long) = markBackedUp(context, BackupFeature.MEDIA, time)
    fun destinationLabel(context: Context): String = destinationLabel(context, BackupFeature.MEDIA)

    fun setAskedBattery(context: Context, asked: Boolean) {
        prefs(context)?.edit()?.putBoolean("asked_battery", asked)?.apply()
    }

    private val sessionLock = Any()

    fun clearSession(context: Context) {
        synchronized(sessionLock) { clearSessionLocked(context) }
        LunaApi.clearRotations()
    }

    private fun clearSessionLocked(context: Context, needsReconnect: Boolean = false): Boolean {
        BackupProgress.clear()
        // Only the signed-in person's values: the migration marker and the
        // uploaded-item log belong to this install, not the session.
        val p = prefs(context)
        val saved = if (p != null) {
            val keepMarker = p.getBoolean("prefs_v2", false)
            val editor = p.edit().clear()
            if (keepMarker) editor.putBoolean("prefs_v2", true)
            if (needsReconnect) editor.putBoolean("needs_reconnect", true)
            editor.commit()
        } else {
            false
        }
        uploadedLog(context).clear()
        return saved
    }

    /**
     * Forget the rejected credential but remember the app must ask to sign in
     * again. Only the session identified by [expectedNonce] is cleared.
     */
    fun signOutForReconnect(context: Context, expectedNonce: String? = sessionNonce(context)): Boolean {
        val cleared = synchronized(sessionLock) {
            if (token(context).isNullOrBlank()) {
                false
            } else if (sessionNonce(context) != expectedNonce) {
                false
            } else {
                clearSessionLocked(context, needsReconnect = true)
            }
        }
        if (cleared) LunaApi.clearRotations()
        return cleared
    }

    /**
     * Which photos and videos already reached each destination. The entries are
     * MediaStore ids, sizes and dates, nothing secret, so they live in a plain
     * append-only file in app storage. In the encrypted prefs every lookup cost a
     * decryption and every save rewrote the whole growing store.
     */
    internal var uploadedFile: (Context) -> java.io.File = {
        java.io.File(it.applicationContext.filesDir, "uploaded-items.txt")
    }

    private fun uploadedLog(context: Context) = UploadedLog(uploadedFile(context))

    /** Items already uploaded to [destination]; load once per run, then check in memory. */
    fun uploadedItems(context: Context, destination: String): MutableSet<String> =
        uploadedLog(context).items(destination)

    fun uploaded(context: Context, destination: String, item: String): Boolean =
        item in uploadedItems(context, destination)

    fun markUploaded(context: Context, destination: String, item: String) {
        try {
            uploadedLog(context).add(destination, item)
        } catch (_: java.io.IOException) {
            throw IllegalStateException("This phone couldn't save backup progress. Try again.")
        }
        markBackedUp(context, BackupFeature.MEDIA)
    }
}
