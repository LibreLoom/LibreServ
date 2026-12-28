package net.plainskill.luna

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/** Periodically sends the rotation request when the daily interval has passed. */
class TokenRotateWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val context = applicationContext
        val nonce = BackupPrefs.sessionNonce(context)
        return when (TokenRotator.rotateIfDue(context, force = false).outcome) {
            TokenRotator.Outcome.REUSE -> {
                BackupPrefs.signOutForReconnect(context, nonce)
                Result.success()
            }
            TokenRotator.Outcome.FAILED -> Result.retry()
            else -> Result.success()
        }
    }

    companion object {
        const val WORK = "luna-token-rotate"
    }
}
