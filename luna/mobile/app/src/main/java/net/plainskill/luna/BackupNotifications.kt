package net.plainskill.luna

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Quiet backup notifications. Progress is silent and updates in place.
 * Features share the channels but use their own notification ids.
 * Alerts fire only when a backup cannot continue (expired token, unmatched
 * version, or last retry), and repeated runs update the same notice instead of
 * alerting again.
 */
class BackupNotifications(private val context: Context) {

    private val manager: NotificationManager
        get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private fun allowed(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED

    fun showProgress(remaining: Int) {
        if (!allowed()) return
        val note = NotificationCompat.Builder(context, PROGRESS_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Copying media to Luna")
            .setContentText(
                if (remaining == 1) "Copying 1 item to Luna…"
                else "Copying $remaining items to Luna…"
            )
            .setProgress(0, 0, true)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
        notify(PROGRESS_ID, note)
    }

    /**
     * The upload stopped and cannot finish without the person. The same
     * notification updates in place without alerting again, so a permanent
     * problem is stated once instead of on every run.
     */
    fun showStopped(message: String) {
        if (!allowed()) return
        val note = NotificationCompat.Builder(context, ALERT_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Media backup stopped")
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .build()
        notify(STATUS_ID, note)
    }

    fun clearProgress() {
        try {
            manager.cancel(PROGRESS_ID)
        } catch (_: SecurityException) {
        }
    }

    /** The problem is gone: take the old stop notice out of the shade too. */
    fun clearStopped() {
        try {
            manager.cancel(STATUS_ID)
        } catch (_: SecurityException) {
        }
    }

    private fun notify(id: Int, note: android.app.Notification) {
        try {
            manager.notify(id, note)
        } catch (_: SecurityException) {
        }
    }

    companion object {
        const val PROGRESS_CHANNEL = "luna-backup-progress"
        const val ALERT_CHANNEL = "luna-backup-alerts"
        private const val STATUS_ID = 2001
        private const val PROGRESS_ID = 2002

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(
                    PROGRESS_CHANNEL,
                    "Backup progress",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Quiet progress while Luna backs up or restores"
                    setShowBadge(false)
                }
            )
            manager.createNotificationChannel(
                NotificationChannel(
                    ALERT_CHANNEL,
                    "Backup alerts",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "When a backup or restore stops and needs you"
                }
            )
        }
    }
}
