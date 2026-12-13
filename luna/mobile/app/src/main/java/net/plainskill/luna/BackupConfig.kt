package net.plainskill.luna

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Reachability + write check for the chosen drive/folder. Used after the user
 * picks a destination, after setup, and before Back up now.
 */
object BackupConfig {
    data class Result(val ok: Boolean, val message: String)

    private const val TEST_DEADLINE_MS = 15_000L
    const val TIMEOUT_MESSAGE =
        "Luna didn't finish checking that folder in time. Check this phone's network connection and the drive on Luna's Files page, then try again."

    fun isGranted(context: Context, permission: String): Boolean =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    /** True when Luna may read photos and videos: all of them, or only the picked ones. */
    fun hasPhotoAccess(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= 33) {
            isGranted(context, Manifest.permission.READ_MEDIA_IMAGES) ||
                isGranted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        } else {
            isGranted(context, Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    /** True when Android shows Luna only the photos and videos someone picked. */
    fun hasSelectedPhotosOnly(context: Context): Boolean =
        Build.VERSION.SDK_INT >= 34 &&
            !isGranted(context, Manifest.permission.READ_MEDIA_IMAGES) &&
            isGranted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)

    /**
     * True when this phone already allows every photo and video, or the ones
     * someone picked. Anything less still needs asking for.
     */
    fun hasFullPhotoAccess(context: Context): Boolean {
        if (hasSelectedPhotosOnly(context)) return true
        return if (Build.VERSION.SDK_INT >= 33) {
            isGranted(context, Manifest.permission.READ_MEDIA_IMAGES) &&
                isGranted(context, Manifest.permission.READ_MEDIA_VIDEO)
        } else {
            isGranted(context, Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    /** True when the location inside photos has not been allowed yet on this phone. */
    fun isMissingMediaLocation(context: Context): Boolean =
        Build.VERSION.SDK_INT >= 29 && !isGranted(context, Manifest.permission.ACCESS_MEDIA_LOCATION)

    /** Photos and videos, including the picked-only access Android 14 added. */
    fun photoPermissions(): Array<String> {
        val list = ArrayList<String>()
        if (Build.VERSION.SDK_INT >= 33) {
            list += Manifest.permission.READ_MEDIA_IMAGES
            list += Manifest.permission.READ_MEDIA_VIDEO
            if (Build.VERSION.SDK_INT >= 34) list += Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
        } else {
            list += Manifest.permission.READ_EXTERNAL_STORAGE
        }
        return list.toTypedArray()
    }

    /**
     * What setup still has to ask for on this phone, and nothing it already
     * allows. Empty means the permission screen can be skipped entirely.
     */
    fun mediaPermissionsToAsk(context: Context): Array<String> {
        val list = ArrayList<String>()
        if (!hasFullPhotoAccess(context)) {
            for (permission in photoPermissions()) {
                if (!isGranted(context, permission)) list += permission
            }
        }
        if (isMissingMediaLocation(context)) list += Manifest.permission.ACCESS_MEDIA_LOCATION
        return list.toTypedArray()
    }

    /** Notifications only need asking on Android 13 and newer. */
    fun notificationPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.POST_NOTIFICATIONS) else emptyArray()

    /** True when photos keep their GPS location when Luna reads them. */
    fun canReadOriginals(context: Context): Boolean =
        Build.VERSION.SDK_INT >= 29 && isGranted(context, Manifest.permission.ACCESS_MEDIA_LOCATION)

    /** Media permissions this phone can still add: videos and locations after an update. */
    fun missingMediaPermissions(context: Context): List<String> {
        // A picked-only grant already covers photos and videos; only the
        // location inside them can still be added on its own. "Allow all" is
        // offered on the Backup page.
        if (hasSelectedPhotosOnly(context)) {
            return if (Build.VERSION.SDK_INT >= 29 && !isGranted(context, Manifest.permission.ACCESS_MEDIA_LOCATION)) {
                listOf(Manifest.permission.ACCESS_MEDIA_LOCATION)
            } else {
                emptyList()
            }
        }
        val wanted = ArrayList<String>()
        if (Build.VERSION.SDK_INT >= 33) {
            wanted += Manifest.permission.READ_MEDIA_VIDEO
        } else {
            wanted += Manifest.permission.READ_EXTERNAL_STORAGE
        }
        if (Build.VERSION.SDK_INT >= 29) wanted += Manifest.permission.ACCESS_MEDIA_LOCATION
        return wanted.filter { !isGranted(context, it) }
    }

    fun photosDeniedMessage(): String =
        "Luna needs access to the photos and videos on this phone. " +
            "Allow it in this phone's Settings -> Apps -> Luna -> Permissions."

    fun hasContactsAccess(context: Context): Boolean =
        isGranted(context, Manifest.permission.READ_CONTACTS)

    fun hasContactsWriteAccess(context: Context): Boolean =
        isGranted(context, Manifest.permission.WRITE_CONTACTS)

    /** Reading a copy back needs only READ_CONTACTS. */
    fun contactsPermissions(): Array<String> = arrayOf(Manifest.permission.READ_CONTACTS)

    /** A restore reads the phone's contacts and writes the missing ones. */
    fun contactsRestorePermissions(): Array<String> =
        arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)

    fun contactsDeniedMessage(): String =
        "Luna needs access to the contacts on this phone. Allow it in this phone's Settings -> Apps -> Luna -> Permissions."

    /**
     * Whether an existing folder is private, from its parent's listing. Null
     * when it cannot be checked (the folder is new or Luna is unreachable).
     */
    fun folderIsPrivate(baseUrl: String, token: String, driveId: String, folder: String): Boolean? {
        val path = folder.trim().trim('/')
        if (path.isEmpty()) return false
        return try {
            val parent = LunaApi.parentPath(path)
            val name = path.substringAfterLast('/')
            LunaApi.listFiles(baseUrl, token, driveId, parent)
                .firstOrNull { it.name == name }
                ?.let { it.isPrivate || it.inPrivate }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Checks the saved folder for one feature. Contacts folders are private by
     * default: a folder that does not exist yet is created that way first.
     */
    fun testSaved(context: Context, feature: BackupFeature = BackupFeature.MEDIA): Result {
        val url = BackupPrefs.baseUrl(context)
        val token = BackupPrefs.token(context)
        val target = BackupPrefs.target(context, feature)
        if (url.isNullOrBlank() || token.isNullOrBlank()) {
            return Result(
                false,
                "You are not signed in. Tap Sign out, then sign in with an access token from Luna -> Settings -> Security.",
            )
        }
        if (target == null) {
            return Result(
                false,
                if (feature == BackupFeature.CONTACTS) {
                    "No contacts folder is chosen yet. Open Settings and pick the drive and folder where contacts should go."
                } else {
                    "No drive is chosen yet. Open Settings and pick the drive and folder where media should go."
                },
            )
        }
        return timed { testBlocking(url, token, target, feature) }
    }

    fun testSaved(context: Context): Result = testSaved(context, BackupFeature.MEDIA)

    fun testForBackupNow(context: Context, feature: BackupFeature = BackupFeature.MEDIA): Result {
        if (!BackupPrefs.configured(context, feature)) {
            return Result(
                false,
                if (feature == BackupFeature.CONTACTS) {
                    "Set up contacts backup first. Luna needs a folder before it can copy your contacts."
                } else {
                    "Finish setup first. Luna needs a drive, a folder, and access to your photos and videos before it can back up."
                },
            )
        }
        if (feature == BackupFeature.MEDIA && !hasPhotoAccess(context)) {
            return Result(false, photosDeniedMessage())
        }
        if (feature == BackupFeature.CONTACTS && !hasContactsAccess(context)) {
            return Result(false, contactsDeniedMessage())
        }
        return testSaved(context, feature)
    }

    fun testForBackupNow(context: Context): Result = testForBackupNow(context, BackupFeature.MEDIA)

    fun test(baseUrl: String, token: String, driveId: String, folder: String): Result {
        return timed {
            testBlocking(baseUrl, token, BackupTarget(driveId, "", folder, false), BackupFeature.MEDIA)
        }
    }

    fun testContacts(baseUrl: String, token: String, driveId: String, folder: String, isPrivate: Boolean = true): Result {
        return timed {
            testBlocking(baseUrl, token, BackupTarget(driveId, "", folder, isPrivate), BackupFeature.CONTACTS)
        }
    }

    private fun timed(block: () -> Result): Result {
        val exec = Executors.newSingleThreadExecutor()
        val future = exec.submit(Callable {
            LunaApi.withDeadline(TEST_DEADLINE_MS, block)
        })
        return try {
            future.get(TEST_DEADLINE_MS + 1_000L, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            future.cancel(true)
            Result(false, TIMEOUT_MESSAGE)
        } catch (e: ExecutionException) {
            val cause = e.cause
            Result(false, LunaApi.describeError(if (cause is Exception) cause else Exception(e.message)))
        } catch (e: Exception) {
            Result(false, LunaApi.describeError(e))
        } finally {
            exec.shutdownNow()
        }
    }

    internal fun testBlocking(
        baseUrl: String,
        token: String,
        driveId: String,
        folder: String,
    ): Result = testBlocking(baseUrl, token, BackupTarget(driveId, "", folder, false), BackupFeature.MEDIA)

    internal fun testBlocking(
        baseUrl: String,
        token: String,
        target: BackupTarget,
        feature: BackupFeature,
    ): Result {
        return try {
            LunaApi.requireCompatible(baseUrl)
            LunaApi.authMe(baseUrl, token)
            val drives = LunaApi.listDrives(baseUrl, token)
            if (drives.isEmpty()) {
                return Result(
                    false,
                    "No drives found on Luna. Make sure the drive is plugged in, or ask an Admin for access to a drive.",
                )
            }
            val drive = drives.firstOrNull { it.id == target.driveId }
                ?: return Result(
                    false,
                    "Luna no longer shows the drive you picked. Make sure it is plugged in, or ask an Admin for access to it.",
                )
            drive.unavailableHelp?.let { return Result(false, it) }
            LunaApi.listFiles(baseUrl, token, target.driveId, target.folder)
            if (feature == BackupFeature.CONTACTS && target.folder.isNotEmpty()) {
                try {
                    LunaApi.mkdir(baseUrl, token, target.driveId, target.folder, isPrivate = target.isPrivate)
                } catch (_: LunaApi.ApiException) {
                    // Already there, or the probe below will say what is wrong.
                }
            }
            LunaApi.probeWrite(baseUrl, token, target.driveId, target.folder)
            val where = if (target.folder.isEmpty()) "${drive.label} (drive root)" else "${drive.label} / ${target.folder}"
            Result(
                true,
                if (feature == BackupFeature.CONTACTS) {
                    "Luna can save contacts to $where."
                } else {
                    "Luna can save media to $where."
                },
            )
        } catch (e: Exception) {
            Result(false, LunaApi.describeError(e))
        }
    }
}
