package net.plainskill.luna

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/**
 * Two independent periodic jobs, one per feature, each with its own
 * constraints. Turning a feature off cancels only its own work.
 */
object WorkScheduler {
    /** Input flag: Back up now runs even when automatic backup is switched off. */
    const val KEY_MANUAL = "manual"

    private const val MEDIA = "luna-photo-backup"
    private const val MEDIA_NOW = "luna-photo-backup-now"
    private const val CONTACTS = "luna-contacts-backup"
    private const val CONTACTS_NOW = "luna-contacts-backup-now"
    // WorkManager runs a periodic worker as soon as its constraints are met
    // unless it has an initial delay. Finishing setup must not start a backup
    // right away. UPDATE keeps the original enqueue time on later calls, so
    // opening the app or changing a setting does not restart the delay.
    private const val FIRST_BACKUP_DELAY_HOURS = 6L

    fun sync(context: Context) = schedule(context)

    fun schedule(context: Context) {
        schedule(context, BackupFeature.MEDIA)
        schedule(context, BackupFeature.CONTACTS)
        scheduleRotate(context)
    }

    /** One daily rotation check while signed in; nothing runs after sign-out. */
    fun scheduleRotate(context: Context) {
        val wm = WorkManager.getInstance(context)
        if (!BackupPrefs.signedIn(context)) {
            wm.cancelUniqueWork(TokenRotateWorker.WORK)
            return
        }
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val request = PeriodicWorkRequestBuilder<TokenRotateWorker>(24, TimeUnit.HOURS)
            .setConstraints(constraints)
            .build()
        wm.enqueueUniquePeriodicWork(TokenRotateWorker.WORK, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    fun schedule(context: Context, feature: BackupFeature) {
        val wm = WorkManager.getInstance(context)
        val unique = periodicName(feature)
        // A paused or unconfigured feature does not need a job that wakes up
        // every six hours only to say it cannot run.
        if (!BackupPrefs.configured(context, feature) || !BackupPrefs.enabled(context, feature)) {
            wm.cancelUniqueWork(unique)
            return
        }
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(
                if (BackupPrefs.requireUnmetered(context, feature)) NetworkType.UNMETERED else NetworkType.CONNECTED,
            )
            .setRequiresCharging(BackupPrefs.requireCharging(context, feature))
            .build()
        val request = when (feature) {
            BackupFeature.MEDIA -> PeriodicWorkRequestBuilder<PhotoBackupWorker>(6, TimeUnit.HOURS)
                .setInitialDelay(FIRST_BACKUP_DELAY_HOURS, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build()
            BackupFeature.CONTACTS -> PeriodicWorkRequestBuilder<ContactsBackupWorker>(6, TimeUnit.HOURS)
                .setInitialDelay(FIRST_BACKUP_DELAY_HOURS, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build()
        }
        wm.enqueueUniquePeriodicWork(unique, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    /** Start one feature now, ignoring its Wi-Fi and charging settings. */
    fun runSoon(context: Context, feature: BackupFeature) {
        if (!BackupPrefs.configured(context, feature)) return
        if (feature == BackupFeature.CONTACTS) {
            if (BackupPrefs.contactsRestoring(context) || ContactsRestoreProgress.active) {
                ContactsBackupWorker.markSkippedForRestore()
                return
            }
            BackupProgress.set(feature, true, "Copying to Luna...", "Starting")
        } else {
            BackupProgress.set(true, "Starting backup…", "Checking for new media")
        }
        val builder = if (feature == BackupFeature.MEDIA) {
            OneTimeWorkRequestBuilder<PhotoBackupWorker>()
        } else {
            OneTimeWorkRequestBuilder<ContactsBackupWorker>()
        }
        val request = builder
            .setInputData(androidx.work.workDataOf(KEY_MANUAL to true))
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            nowName(feature),
            ExistingWorkPolicy.REPLACE,
            request,
        )
        schedule(context)
    }

    fun runSoon(context: Context) = runSoon(context, BackupFeature.MEDIA)

    fun cancel(context: Context) {
        val wm = WorkManager.getInstance(context)
        wm.cancelUniqueWork(MEDIA)
        wm.cancelUniqueWork(MEDIA_NOW)
        wm.cancelUniqueWork(CONTACTS)
        wm.cancelUniqueWork(CONTACTS_NOW)
        wm.cancelUniqueWork(ContactsRestoreWorker.WORK)
        wm.cancelUniqueWork(TokenRotateWorker.WORK)
    }

    fun cancel(context: Context, feature: BackupFeature) {
        val wm = WorkManager.getInstance(context)
        wm.cancelUniqueWork(periodicName(feature))
        wm.cancelUniqueWork(nowName(feature))
    }

    internal fun periodicName(feature: BackupFeature): String =
        if (feature == BackupFeature.MEDIA) MEDIA else CONTACTS

    internal fun nowName(feature: BackupFeature): String =
        if (feature == BackupFeature.MEDIA) MEDIA_NOW else CONTACTS_NOW
}
