package net.plainskill.luna

import android.content.Context
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters

/**
 * Backs up photos and videos not yet copied to this destination to the chosen drive under
 * `<folder>/<year>/<month>/`. Runs under WorkManager constraints, promotes
 * itself to a data-sync foreground job so Android does not kill the upload,
 * and only alerts when backup cannot continue.
 */
class PhotoBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val context = applicationContext
        val token = BackupPrefs.token(context)
        val baseUrl = BackupPrefs.baseUrl(context)
        val manual = inputData.getBoolean(WorkScheduler.KEY_MANUAL, false)
        if (token == null || baseUrl == null || (!BackupPrefs.backupEnabled(context) && !manual) || !BackupPrefs.configured(context, BackupFeature.MEDIA)) {
            // Say why nothing ran; "up to date" would be a guess.
            BackupProgress.idle(
                when {
                    token == null || baseUrl == null -> "You are not signed in."
                    !BackupPrefs.configured(context, BackupFeature.MEDIA) -> "Setup is not finished."
                    !BackupPrefs.backupEnabled(context) && !manual -> "Backup is paused."
                    else -> "Setup is not finished."
                },
            )
            return Result.success()
        }
        if (!BackupConfig.hasPhotoAccess(context)) {
            val message = BackupConfig.photosDeniedMessage()
            BackupProgress.fail(message)
            return Result.failure()
        }
        val notifier = BackupNotifications(context)
        BackupProgress.set(true, "Copying media to Luna", "Checking for new media")
        // The foreground promotion (and its notification) waits for the first
        // upload: a check that finds nothing new stays a quiet background job.
        var lastForegroundAt = 0L

        return try {
            LunaApi.requireCompatible(baseUrl)
            val driveId = LunaApi.resolveDriveId(baseUrl, token, BackupPrefs.driveId(context))
            val folder = BackupPrefs.folderPrefix(context)
            // History belongs to the destination, not a global media timestamp.
            val destination = "$baseUrl/$driveId/$folder"
            val since = 0L
            // Files Luna can never store on this drive (a refused name, a file bigger
            // than the drive allows) are set aside so one of them cannot block the rest.
            var refused = 0
            var refusedWhy = ""
            // One read of the upload record per run, then in-memory checks.
            val done = BackupPrefs.uploadedItems(context, destination)

            data class MediaCol(val id: Int, val name: Int, val size: Int, val date: Int)

            suspend fun backupUri(collection: Uri, projection: Array<String>, selection: String, args: Array<String>, sort: String): Result? {
                val media = context.contentResolver.query(collection, projection, selection, args, sort)
                    // IllegalStateException, not IOException: describeError would call it a network failure.
                    ?: throw IllegalStateException("This phone couldn't list your photos and videos. Try again.")
                media.use { cursor ->
                    val cols = MediaCol(
                        cursor.getColumnIndexOrThrow(projection[0]),
                        cursor.getColumnIndexOrThrow(projection[1]),
                        cursor.getColumnIndexOrThrow(projection[2]),
                        cursor.getColumnIndexOrThrow(projection[3]),
                    )
                    var remaining = cursor.count
                    while (cursor.moveToNext()) {
                        if (isStopped) {
                            BackupProgress.idle("Backup paused. Luna tries again later, or you can tap Back up now.")
                            return Result.retry()
                        }
                        val id = cursor.getLong(cols.id)
                        val name = cursor.getString(cols.name).orEmpty().ifEmpty {
                            if (collection == MediaStore.Video.Media.EXTERNAL_CONTENT_URI) "video-$id.mp4" else "photo-$id.jpg"
                        }
                        val size = cursor.getLong(cols.size)
                        val date = cursor.getLong(cols.date)
                        val uri = android.content.ContentUris.withAppendedId(collection, id)
                        val item = "$uri:$size:$date"
                        if (item in done) {
                            remaining--
                            continue
                        }
                        BackupProgress.set(true, "Copying media to Luna", name)
                        // Rebuilding the notification per item is wasted work on a fast
                        // run of small photos; refresh it at most every couple of seconds.
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (remaining > 0 && (lastForegroundAt == 0L || now - lastForegroundAt >= FOREGROUND_REFRESH_MS)) {
                            lastForegroundAt = now
                            try {
                                setForeground(foregroundInfo(progressText(remaining)))
                            } catch (_: Exception) {
                                notifier.showProgress(remaining)
                            }
                        }
                        val source = openMedia(context, uri)
                        source.use { stream ->
                            val month = java.text.SimpleDateFormat("yyyy/MM", java.util.Locale.US)
                                .format(java.util.Date(date * 1000))
                            // A content-derived name is stable across retries and cannot collide
                            // with a different photo sharing the camera's filename.
                            val digest = java.security.MessageDigest.getInstance("SHA-256")
                            sourceDigest(context, uri, digest)
                            val hash = digest.digest().joinToString("") { "%02x".format(it) }
                            val stem = LunaApi.safeNamePart(name.substringBeforeLast('.', name).take(24))
                            val ext = LunaApi.safeNamePart(name.substringAfterLast('.', "").take(12))
                            val remoteName = "$stem-$hash" + if (ext.isEmpty()) "" else ".$ext"
                            try {
                                LunaApi.uploadStream(baseUrl, token, driveId, LunaApi.joinPath(folder, month), remoteName, size, stream)
                            } catch (e: LunaApi.ApiException) {
                                if (!e.fileRefused) throw e
                                refused++
                                if (refusedWhy.isEmpty()) refusedWhy = e.message.orEmpty()
                            }
                            // Handled either way: a refused file is not retried on every run.
                            BackupPrefs.markUploaded(context, destination, item)
                            done.add(item)
                        }
                        remaining--
                    }
                }
                return null
            }

            val imageProjection = arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.SIZE,
                MediaStore.Images.Media.DATE_ADDED,
            )
            backupUri(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                imageProjection,
                "${MediaStore.Images.Media.DATE_ADDED} >= ?",
                arrayOf(since.toString()),
                "${MediaStore.Images.Media.DATE_ADDED} ASC",
            )?.let { return it }

            val videoProjection = arrayOf(
                MediaStore.Video.Media._ID,
                MediaStore.Video.Media.DISPLAY_NAME,
                MediaStore.Video.Media.SIZE,
                MediaStore.Video.Media.DATE_ADDED,
            )
            backupUri(
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                videoProjection,
                "${MediaStore.Video.Media.DATE_ADDED} >= ?",
                arrayOf(since.toString()),
                "${MediaStore.Video.Media.DATE_ADDED} ASC",
            )?.let { return it }

            notifier.clearProgress()
            notifier.clearStopped()
            if (refused > 0) {
                // Some files were skipped, but the upload itself finished, so
                // this is not a stop alert. The Backup page keeps the reason.
                BackupProgress.idle("Some media wasn't uploaded.", lastError = LunaApi.refusedSummary(refused, refusedWhy))
            } else {
                BackupProgress.idle()
            }
            Result.success()
        } catch (e: LunaApi.IncompatibleException) {
            // Retrying won't help; the person has to update Luna or this app.
            val message = LunaApi.describeError(e)
            BackupProgress.fail(message)
            notifier.clearProgress()
            notifier.showStopped(message)
            Result.failure()
        } catch (_: LunaApi.StaleSessionException) {
            // The session ended or was replaced; stop without touching the new one.
            BackupProgress.idle()
            notifier.clearProgress()
            Result.failure()
        } catch (e: LunaApi.ApiException) {
            val message = LunaApi.describeError(e)
            BackupProgress.fail(message)
            notifier.clearProgress()
            if (e.unauthorized || e.reason == "drive_unavailable") {
                // A drive that can't be used right now needs a person to fix it,
                // not three failed retries.
                notifier.showStopped(message)
                Result.failure()
            } else if (runAttemptCount < 3) {
                Result.retry()
            } else {
                notifier.showStopped(message)
                Result.failure()
            }
        } catch (e: Exception) {
            val message = LunaApi.describeError(e)
            BackupProgress.fail(message)
            notifier.clearProgress()
            if (runAttemptCount < 3) Result.retry() else {
                notifier.showStopped(message)
                Result.failure()
            }
        }
    }

    /**
     * Opens the photo as it is on disk. Without `setRequireOriginal` Android
     * zeroes the GPS location inside the file, so the backup would lose it.
     */
    private fun openMedia(context: Context, uri: Uri): java.io.InputStream {
        val original = if (BackupConfig.canReadOriginals(context)) {
            try {
                MediaStore.setRequireOriginal(uri)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        if (original != null) {
            try {
                context.contentResolver.openInputStream(original)?.let { return it }
            } catch (_: SecurityException) {
                // Location access was taken away; the plain copy still uploads.
            } catch (_: UnsupportedOperationException) {
            }
        }
        return context.contentResolver.openInputStream(uri)
            ?: throw IllegalStateException("This phone couldn't open a photo or video to back up. Try again.")
    }

    private fun sourceDigest(context: Context, uri: Uri, digest: java.security.MessageDigest) {
        val source = openMedia(context, uri)
        source.use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
    }

    private fun progressText(remaining: Int): String =
        if (remaining == 1) "Copying 1 item to Luna…"
        else "Copying $remaining items to Luna…"

    private fun foregroundInfo(text: String): ForegroundInfo {
        val note = NotificationCompat.Builder(applicationContext, BackupNotifications.PROGRESS_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Copying media to Luna")
            .setContentText(text)
            .setProgress(0, 0, true)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
        return if (Build.VERSION.SDK_INT >= 29) {
            ForegroundInfo(FOREGROUND_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(FOREGROUND_ID, note)
        }
    }

    companion object {
        private const val FOREGROUND_ID = 2002
        private const val FOREGROUND_REFRESH_MS = 2_000L
    }
}
