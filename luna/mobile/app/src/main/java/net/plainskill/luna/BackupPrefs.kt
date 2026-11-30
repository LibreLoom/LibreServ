package net.plainskill.luna

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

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
            cached ?: storeFactory(context.applicationContext)?.also { cached = it }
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

    fun token(context: Context): String? = prefs(context)?.getString("token", null)
    fun username(context: Context): String? = prefs(context)?.getString("username", null)

    /** What the app shows for this person; the username when none is saved. */
    fun displayName(context: Context): String? =
        prefs(context)?.getString("display_name", null)?.takeIf { it.isNotBlank() }
            ?: username(context)
    fun baseUrl(context: Context): String? = prefs(context)?.getString("base_url", null)
    fun driveId(context: Context): String? = prefs(context)?.getString("drive_id", null)
    fun driveLabel(context: Context): String? = prefs(context)?.getString("drive_label", null)
    fun folderPrefix(context: Context): String =
        prefs(context)?.getString("folder_prefix", DEFAULT_FOLDER)?.trim()?.trim('/') ?: DEFAULT_FOLDER
    fun setupComplete(context: Context): Boolean =
        prefs(context)?.getBoolean("setup_complete", false) ?: false
    fun requireUnmetered(context: Context): Boolean =
        prefs(context)?.getBoolean("require_unmetered", true) ?: true
    fun requireCharging(context: Context): Boolean =
        prefs(context)?.getBoolean("require_charging", true) ?: true
    fun backupEnabled(context: Context): Boolean =
        prefs(context)?.getBoolean("backup_enabled", true) ?: true
    fun askedBattery(context: Context): Boolean =
        prefs(context)?.getBoolean("asked_battery", false) ?: false
    fun askedMediaExtras(context: Context): Boolean =
        prefs(context)?.getBoolean("asked_media_extras", false) ?: false
    fun setAskedMediaExtras(context: Context, asked: Boolean) {
        prefs(context)?.edit()?.putBoolean("asked_media_extras", asked)?.apply()
    }
    fun lastBackupAt(context: Context): Long = prefs(context)?.getLong("last_upload_completed_at", 0L) ?: 0L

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
        val p = prefs(context)
            ?: throw IllegalStateException("This phone couldn't store the sign-in safely. Photo upload can't start.")
        p.edit()
            .putString("base_url", baseUrl)
            .putString("token", token)
            .putString("username", username)
            .putString("display_name", displayName.ifBlank { username })
            .putBoolean("backup_enabled", true)
            .putBoolean("setup_complete", false)
            .apply {
                if (driveId != null) putString("drive_id", driveId)
                if (driveLabel != null) putString("drive_label", driveLabel)
            }
            .apply()
    }

    fun setDisplayName(context: Context, displayName: String) {
        prefs(context)?.edit()?.putString("display_name", displayName)?.apply()
    }

    fun setBackupEnabled(context: Context, enabled: Boolean) {
        prefs(context)?.edit()?.putBoolean("backup_enabled", enabled)?.apply()
    }

    fun setRequireUnmetered(context: Context, value: Boolean) {
        prefs(context)?.edit()?.putBoolean("require_unmetered", value)?.apply()
    }

    fun setRequireCharging(context: Context, value: Boolean) {
        prefs(context)?.edit()?.putBoolean("require_charging", value)?.apply()
    }

    fun setDrive(context: Context, id: String, label: String) {
        prefs(context)?.edit()?.putString("drive_id", id)?.putString("drive_label", label)?.apply()
    }

    fun setFolderPrefix(context: Context, folder: String) {
        prefs(context)?.edit()?.putString("folder_prefix", folder.trim().trim('/'))?.apply()
    }

    fun setSetupComplete(context: Context, complete: Boolean) {
        prefs(context)?.edit()?.putBoolean("setup_complete", complete)?.apply()
    }

    fun destinationLabel(context: Context): String {
        val drive = driveLabel(context)?.ifBlank { null } ?: "Drive"
        val folder = folderPrefix(context)
        return if (folder.isEmpty()) "$drive · Drive root" else "$drive · $folder"
    }

    fun setAskedBattery(context: Context, asked: Boolean) {
        prefs(context)?.edit()?.putBoolean("asked_battery", asked)?.apply()
    }

    fun clearSession(context: Context) {
        prefs(context)?.edit()?.clear()?.apply()
        uploadedLog(context).clear()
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
            throw IllegalStateException("This phone couldn't save upload progress. Try again.")
        }
        prefs(context)?.edit()?.putLong("last_upload_completed_at", System.currentTimeMillis())?.apply()
    }

    fun markBackedUp(context: Context, time: Long) {
        prefs(context)?.edit()?.putLong("last_upload_completed_at", time)?.apply()
    }
}
