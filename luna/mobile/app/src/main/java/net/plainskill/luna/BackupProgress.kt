package net.plainskill.luna

/**
 * In-memory snapshot of the current backup, one per feature. The pages poll
 * this the way desktop reads the live session list. Media and contacts never
 * overwrite each other's status.
 */
object BackupProgress {
    data class Snapshot(
        val running: Boolean,
        val heading: String,
        val detail: String,
        val lastError: String,
        val updatedAtMs: Long,
    )

    private fun idleSnapshot(heading: String) = Snapshot(
        running = false,
        heading = heading,
        detail = "",
        lastError = "",
        updatedAtMs = 0L,
    )

    @Volatile
    private var media: Snapshot = idleSnapshot("No backup is running.")

    @Volatile
    private var contacts: Snapshot = idleSnapshot("Up to date.")

    /** Forget a previous session's status; a new sign-in starts with no backup history. */
    fun clear() {
        media = idleSnapshot("No backup is running.")
        contacts = idleSnapshot("Up to date.")
    }

    fun snapshot(feature: BackupFeature): Snapshot = when (feature) {
        BackupFeature.MEDIA -> media
        BackupFeature.CONTACTS -> contacts
    }

    fun set(
        feature: BackupFeature,
        running: Boolean,
        heading: String,
        detail: String = "",
        lastError: String = "",
    ) {
        val next = Snapshot(running, heading, detail, lastError, System.currentTimeMillis())
        when (feature) {
            BackupFeature.MEDIA -> media = next
            BackupFeature.CONTACTS -> contacts = next
        }
    }

    fun idle(
        feature: BackupFeature,
        heading: String = "Everything is up to date.",
        lastError: String = "",
    ) = set(feature, false, heading, "", lastError)

    fun fail(feature: BackupFeature, message: String) {
        idle(feature, if (feature == BackupFeature.MEDIA) "Backup could not finish." else "Last backup failed.", message)
    }

    // Media keeps the original one-argument calls its worker and tests use.
    val snapshot: Snapshot get() = media

    fun set(running: Boolean, heading: String, detail: String = "", lastError: String = "") =
        set(BackupFeature.MEDIA, running, heading, detail, lastError)

    fun idle(heading: String = "Everything is up to date.", lastError: String = "") =
        idle(BackupFeature.MEDIA, heading, lastError)

    fun fail(message: String) = fail(BackupFeature.MEDIA, message)
}
