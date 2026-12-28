package net.plainskill.luna

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters

/**
 * Runs a restore off the screen as a short foreground job, so leaving the
 * restore page does not kill it. Progress lives in [ContactsRestoreProgress];
 * the notification mirrors the same count and opens the page.
 */
class ContactsRestoreWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val driveId = inputData.getString(KEY_DRIVE_ID) ?: return Result.failure()
        val vcfPath = inputData.getString(KEY_VCF_PATH) ?: return Result.failure()
        val sidecar = inputData.getString(KEY_SIDECAR)?.let { ContactsSidecar.parse(it) }
        val request = ContactsRestoreRequest(
            driveId = driveId,
            driveLabel = inputData.getString(KEY_DRIVE_LABEL).orEmpty(),
            folder = inputData.getString(KEY_FOLDER).orEmpty(),
            vcfPath = vcfPath,
            sidecar = sidecar,
            accountType = inputData.getString(KEY_ACCOUNT_TYPE),
            accountName = inputData.getString(KEY_ACCOUNT_NAME),
        )

        ContactsRestoreProgress.start()
        BackupPrefs.setContactsRestoring(applicationContext, true)
        var lastShown = 0L
        try {
            BackupNotifications.ensureChannels(applicationContext)
            try {
                setForeground(foregroundInfo(0, 0))
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                // WorkManager may refuse the promotion; the restore can still run.
            }
            val result = ContactsRestore(
                context = applicationContext,
                request = request,
                onProgress = { processed, total, added, merged, left ->
                    ContactsRestoreProgress.progress(processed, total, added, merged, left)
                    val now = android.os.SystemClock.elapsedRealtime()
                    if (now - lastShown >= NOTIFICATION_MS) {
                        lastShown = now
                        updateNotification(processed, total)
                    }
                },
                isStopped = { this@ContactsRestoreWorker.isStopped },
            ).run()
            ContactsRestoreProgress.finish(result)
            cancelNotification()
            return Result.success()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: LunaApi.ApiException) {
            val message = LunaApi.describeError(e)
            if (e.unauthorized) BackupPrefs.signOutForReconnect(applicationContext)
            ContactsRestoreProgress.fail(message)
            cancelNotification()
            showFailed(message)
            return Result.failure()
        } catch (_: SecurityException) {
            val message = BackupConfig.contactsDeniedMessage()
            ContactsRestoreProgress.fail(message)
            cancelNotification()
            showFailed(message)
            return Result.failure()
        } catch (e: Exception) {
            val message = LunaApi.describeError(e)
            ContactsRestoreProgress.fail(message)
            cancelNotification()
            showFailed(message)
            return Result.failure()
        } finally {
            BackupPrefs.setContactsRestoring(applicationContext, false)
        }
    }

    private fun cancelNotification() {
        try {
            (applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .cancel(RESTORE_PROGRESS_ID)
        } catch (_: Exception) {
        }
    }

    private fun showFailed(message: String) {
        if (!notificationsAllowed()) return
        val note = NotificationCompat.Builder(applicationContext, BackupNotifications.ALERT_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Restore stopped")
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(openRestore())
            .build()
        try {
            (applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .notify(RESTORE_ALERT_ID, note)
        } catch (_: SecurityException) {
        }
    }

    private fun notificationsAllowed(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            androidx.core.content.ContextCompat.checkSelfPermission(
                applicationContext,
                android.Manifest.permission.POST_NOTIFICATIONS,
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED

    private fun openRestore(): PendingIntent {
        val intent = RestoreActivity.intentForRunning(applicationContext)
        return PendingIntent.getActivity(
            applicationContext,
            RESTORE_PROGRESS_ID,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun foregroundInfo(processed: Int, total: Int): ForegroundInfo {
        val note = buildNotification(processed, total)
        return if (Build.VERSION.SDK_INT >= 29) {
            ForegroundInfo(RESTORE_PROGRESS_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(RESTORE_PROGRESS_ID, note)
        }
    }

    /** Updates the foreground notification in place; setForeground is suspend-only. */
    private fun updateNotification(processed: Int, total: Int) {
        try {
            (applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .notify(RESTORE_PROGRESS_ID, buildNotification(processed, total))
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(processed: Int, total: Int): android.app.Notification {
        val text = if (total <= 0) {
            applicationContext.getString(R.string.restore_restoring)
        } else {
            applicationContext.getString(R.string.restore_progress_notification, processed, total)
        }
        return NotificationCompat.Builder(applicationContext, BackupNotifications.PROGRESS_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Restoring contacts")
            .setContentText(text)
            .apply {
                if (total > 0) {
                    setProgress(100, (processed * 100 / total).coerceIn(0, 100), false)
                } else {
                    setProgress(0, 0, true)
                }
            }
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openRestore())
            .build()
    }

    companion object {
        private const val RESTORE_PROGRESS_ID = 2103
        private const val RESTORE_ALERT_ID = 2106
        private const val NOTIFICATION_MS = 1_000L

        /** One restore at a time; Try again replaces a stopped run. */
        const val WORK = "luna-contacts-restore"

        const val KEY_DRIVE_ID = "drive_id"
        const val KEY_DRIVE_LABEL = "drive_label"
        const val KEY_FOLDER = "folder"
        const val KEY_VCF_PATH = "vcf_path"
        const val KEY_SIDECAR = "sidecar"
        const val KEY_ACCOUNT_TYPE = "account_type"
        const val KEY_ACCOUNT_NAME = "account_name"
    }
}
