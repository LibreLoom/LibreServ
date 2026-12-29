package net.plainskill.luna

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import java.io.ByteArrayInputStream
import java.io.File

/**
 * Writes one `contacts.vcf` and its sidecar to the chosen folder. Change
 * detection keeps a six-hourly run from rebuilding a photo-heavy export:
 * matching contact timestamps skip the export, a matching byte hash skips the
 * upload, and a full export at least daily is the backstop.
 */
class ContactsBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val context = applicationContext
        BackupNotifications.ensureChannels(context)
        val token = BackupPrefs.token(context)
        val baseUrl = BackupPrefs.baseUrl(context)
        if (token == null || baseUrl == null) {
            BackupProgress.idle(BackupFeature.CONTACTS, "You are not signed in.")
            return Result.success()
        }
        if (!BackupPrefs.configured(context, BackupFeature.CONTACTS)) {
            BackupProgress.idle(BackupFeature.CONTACTS, "Not backed up yet.")
            return Result.success()
        }
        if (!BackupPrefs.enabled(context, BackupFeature.CONTACTS) && !inputData.getBoolean(WorkScheduler.KEY_MANUAL, false)) {
            BackupProgress.idle(BackupFeature.CONTACTS, "Backup is off.")
            return Result.success()
        }
        if (BackupPrefs.contactsRestoring(context) || ContactsRestoreProgress.active) {
            markSkippedForRestore()
            return Result.success()
        }
        if (!BackupConfig.hasContactsAccess(context)) {
            BackupProgress.fail(BackupFeature.CONTACTS, BackupConfig.contactsDeniedMessage())
            return Result.failure()
        }
        val target = BackupPrefs.target(context, BackupFeature.CONTACTS)
            ?: run {
                BackupProgress.idle(BackupFeature.CONTACTS, "Not backed up yet.")
                return Result.success()
            }

        val count = try {
            ContactsVCard.countContacts(context)
        } catch (_: SecurityException) {
            BackupProgress.fail(BackupFeature.CONTACTS, BackupConfig.contactsDeniedMessage())
            return Result.failure()
        }
        if (count == 0) {
            BackupProgress.idle(BackupFeature.CONTACTS, "No contacts on this phone.")
            return Result.success()
        }

        // A one-time run can overlap a periodic one; never share the cache file.
        val cache = File.createTempFile("contacts-backup-", ".vcf", context.cacheDir)
        return try {
            val fingerprint = try {
                ContactsVCard.fingerprint(context)
            } catch (_: SecurityException) {
                BackupProgress.fail(BackupFeature.CONTACTS, BackupConfig.contactsDeniedMessage())
                return Result.failure()
            }
            val now = System.currentTimeMillis()
            val freshEnough = now - BackupPrefs.contactsLastExportAt(context) < DAY_MS
            val manual = inputData.getBoolean(WorkScheduler.KEY_MANUAL, false)
            // Back up now always checks the copy; only the timer may skip the work.
            if (!manual && fingerprint != null &&
                fingerprint == BackupPrefs.contactsFingerprint(context) &&
                freshEnough
            ) {
                BackupProgress.idle(BackupFeature.CONTACTS)
                return Result.success()
            }

            BackupProgress.set(BackupFeature.CONTACTS, true, "Copying to Luna...", "Reading contacts")
            val export = ContactsVCard.export(context, cache)
            if (export.contacts == 0) {
                BackupProgress.idle(BackupFeature.CONTACTS, "No contacts on this phone.")
                return Result.success()
            }
            // The same bytes do not prove the copy is still on Luna: a drive
            // may have been cleaned out since. Check before skipping the upload.
            if (export.sha256 == BackupPrefs.contactsUploadHash(context) &&
                remoteCopyExists(baseUrl, token, target)
            ) {
                BackupPrefs.markContactsExported(context, fingerprint, now)
                BackupPrefs.markBackedUp(context, BackupFeature.CONTACTS, now)
                BackupProgress.idle(BackupFeature.CONTACTS)
                return Result.success()
            }

            LunaApi.requireCompatible(baseUrl)
            val driveId = LunaApi.resolveDriveId(baseUrl, token, target.driveId)
            if (target.folder.isNotEmpty()) {
                try {
                    LunaApi.mkdir(baseUrl, token, driveId, target.folder, isPrivate = target.isPrivate)
                } catch (_: LunaApi.ApiException) {
                    // Already there, or the upload below says what is wrong.
                }
            }

            BackupProgress.set(
                BackupFeature.CONTACTS,
                true,
                "Copying to Luna...",
                "$count contacts",
            )
            try {
                setForeground(foregroundInfo(0))
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                // WorkManager may refuse the promotion; the upload can still run.
            }

            cache.inputStream().use { stream ->
                LunaApi.uploadStream(
                    baseUrl,
                    token,
                    driveId,
                    target.folder,
                    ContactsSidecar.VCARD_NAME,
                    cache.length(),
                    stream,
                )
            }
            val sidecar = ContactsSidecar(
                schema = ContactsSidecar.SCHEMA,
                app = "luna-android/${BuildConfig.VERSION_NAME}",
                device = Build.MODEL.ifBlank { "Android" },
                exportedAt = now / 1000,
                contacts = export.contacts,
                bytes = export.bytes,
                sha256 = export.sha256,
                photos = true,
            )
            val bytes = sidecar.toJson().toByteArray(Charsets.UTF_8)
            ByteArrayInputStream(bytes).use { stream ->
                LunaApi.uploadStream(
                    baseUrl,
                    token,
                    driveId,
                    target.folder,
                    ContactsSidecar.FILE_NAME,
                    bytes.size.toLong(),
                    stream,
                )
            }

            BackupPrefs.markContactsExported(context, fingerprint, now)
            BackupPrefs.markContactsUploaded(context, export.sha256, now)
            clearForeground()
            BackupProgress.idle(BackupFeature.CONTACTS)
            return Result.success()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: LunaApi.IncompatibleException) {
            val message = LunaApi.describeError(e)
            BackupProgress.fail(BackupFeature.CONTACTS, message)
            clearForeground()
            showStopped(message)
            return Result.failure()
        } catch (_: LunaApi.StaleSessionException) {
            // The session ended or was replaced; stop without touching the new one.
            BackupProgress.idle(BackupFeature.CONTACTS)
            clearForeground()
            return Result.failure()
        } catch (e: LunaApi.ApiException) {
            val message = LunaApi.describeError(e)
            BackupProgress.fail(BackupFeature.CONTACTS, message)
            clearForeground()
            if (e.unauthorized || e.reason == "drive_unavailable") {
                // A drive that can't be used right now needs a person to fix it,
                // not three failed retries.
                showStopped(message)
                Result.failure()
            } else if (runAttemptCount < 3) {
                Result.retry()
            } else {
                showStopped(message)
                Result.failure()
            }
        } catch (_: SecurityException) {
            val message = BackupConfig.contactsDeniedMessage()
            BackupProgress.fail(BackupFeature.CONTACTS, message)
            clearForeground()
            showStopped(message)
            Result.failure()
        } catch (e: Exception) {
            val message = LunaApi.describeError(e)
            BackupProgress.fail(BackupFeature.CONTACTS, message)
            clearForeground()
            if (runAttemptCount < 3) {
                Result.retry()
            } else {
                showStopped(message)
                Result.failure()
            }
        } finally {
            cache.delete()
        }
    }

    /** Both halves of the pair exist in the folder; a missing folder means upload. */
    private fun remoteCopyExists(baseUrl: String, token: String, target: BackupTarget): Boolean {
        LunaApi.requireCompatible(baseUrl)
        val driveId = LunaApi.resolveDriveId(baseUrl, token, target.driveId)
        val entries = try {
            LunaApi.listFiles(baseUrl, token, driveId, target.folder)
        } catch (_: LunaApi.ApiException) {
            return false
        }
        val names = entries.filter { !it.isDir }.map { it.name }
        return ContactsSidecar.VCARD_NAME in names && ContactsSidecar.FILE_NAME in names
    }

    private fun clearForeground() {
        try {
            (applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .cancel(CONTACTS_PROGRESS_ID)
        } catch (_: Exception) {
        }
    }

    private fun showStopped(message: String) {
        if (!notificationsAllowed()) return
        val note = NotificationCompat.Builder(applicationContext, BackupNotifications.ALERT_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Contacts backup stopped")
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .build()
        try {
            (applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .notify(CONTACTS_ALERT_ID, note)
        } catch (_: SecurityException) {
        }
    }

    private fun notificationsAllowed(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            androidx.core.content.ContextCompat.checkSelfPermission(
                applicationContext,
                android.Manifest.permission.POST_NOTIFICATIONS,
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED

    private fun foregroundInfo(progress: Int): ForegroundInfo {
        val big = Build.VERSION.SDK_INT >= 31
        val note = NotificationCompat.Builder(applicationContext, BackupNotifications.PROGRESS_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Copying contacts to Luna")
            .setContentText(if (progress > 0) "$progress contacts" else "Reading contacts")
            .setProgress(0, 0, true)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
        return if (big) {
            ForegroundInfo(CONTACTS_PROGRESS_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(CONTACTS_PROGRESS_ID, note)
        }
    }

    companion object {
        private const val DAY_MS = 24 * 60 * 60 * 1000L
        private const val CONTACTS_PROGRESS_ID = 2104
        private const val CONTACTS_ALERT_ID = 2105

        fun markSkippedForRestore() {
            BackupProgress.idle(BackupFeature.CONTACTS, "Contacts are being restored.")
        }
    }
}
