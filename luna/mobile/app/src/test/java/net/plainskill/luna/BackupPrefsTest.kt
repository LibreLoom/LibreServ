package net.plainskill.luna

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class BackupPrefsTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun usePlainStore() {
        BackupPrefs.storeFactory = { it.getSharedPreferences("test_backup", Context.MODE_PRIVATE) }
        BackupPrefs.clearSession(context)
    }

    @After
    fun resetStore() {
        BackupPrefs.clearSession(context)
        BackupPrefs.storeFactory = { null }
    }

    @Test
    fun completedItemsBelongToTheirDestination() {
        BackupPrefs.markUploaded(context, "luna/drive-a/photos", "image:42:100:123")
        assertTrue(BackupPrefs.uploaded(context, "luna/drive-a/photos", "image:42:100:123"))
        assertFalse(BackupPrefs.uploaded(context, "luna/drive-b/photos", "image:42:100:123"))
        assertFalse(BackupPrefs.uploaded(context, "luna/drive-a/other", "image:42:100:123"))
        assertFalse(BackupPrefs.uploaded(context, "luna/drive-a/photos", "image:43:100:123"))
    }

    @Test
    fun aFreshInstallIsSignedOutWithSafeDefaults() {
        assertFalse(BackupPrefs.signedIn(context))
        assertNull(BackupPrefs.token(context))
        assertFalse(BackupPrefs.setupComplete(context))
        // Backup waits for Wi-Fi and charging unless the person says otherwise.
        assertTrue(BackupPrefs.requireUnmetered(context))
        assertTrue(BackupPrefs.requireCharging(context))
        assertTrue(BackupPrefs.backupEnabled(context))
        assertFalse(BackupPrefs.askedBattery(context))
        assertEquals(0L, BackupPrefs.lastBackupAt(context))
        assertEquals(BackupPrefs.DEFAULT_FOLDER, BackupPrefs.folderPrefix(context))
    }

    @Test
    fun savingASessionSignsInAndRestartsSetup() {
        BackupPrefs.setSetupComplete(context, true)
        BackupPrefs.setBackupEnabled(context, false)
        BackupPrefs.saveSession(
            context, "http://luna.local", "tok", "max", "d1", "Photos",
            displayName = "Max Mustermann",
        )
        assertTrue(BackupPrefs.signedIn(context))
        assertEquals("tok", BackupPrefs.token(context))
        assertEquals("max", BackupPrefs.username(context))
        assertEquals("Max Mustermann", BackupPrefs.displayName(context))
        assertEquals("http://luna.local", BackupPrefs.baseUrl(context))
        assertEquals("d1", BackupPrefs.driveId(context))
        assertEquals("Photos", BackupPrefs.driveLabel(context))
        // A new sign-in turns backup on but makes the person confirm the destination again.
        assertTrue(BackupPrefs.backupEnabled(context))
        assertFalse(BackupPrefs.setupComplete(context))
    }

    @Test
    fun anOldSessionWithoutADisplayNameShowsTheUsernameUntilLunaSaysOtherwise() {
        // Sessions saved before display names were stored have no display_name key.
        context.getSharedPreferences("test_backup", Context.MODE_PRIVATE).edit()
            .putString("username", "max")
            .apply()
        assertEquals("max", BackupPrefs.displayName(context))
        BackupPrefs.setDisplayName(context, "Max Mustermann")
        assertEquals("Max Mustermann", BackupPrefs.displayName(context))
    }

    @Test
    fun signingInWithoutADriveKeepsTheOneAlreadyChosen() {
        BackupPrefs.setDrive(context, "d9", "Spare")
        BackupPrefs.saveSession(context, "http://luna.local", "tok2", "max")
        assertEquals("d9", BackupPrefs.driveId(context))
        assertEquals("Spare", BackupPrefs.driveLabel(context))
    }

    @Test
    fun clearingTheSessionForgetsEverything() {
        BackupPrefs.saveSession(context, "http://luna.local", "tok", "max", "d1", "Photos")
        BackupPrefs.markBackedUp(context, 1234L)
        BackupPrefs.markUploaded(context, "luna/d1/photos", "image:1:2:3")
        BackupPrefs.clearSession(context)
        assertFalse(BackupPrefs.signedIn(context))
        assertFalse(BackupPrefs.uploaded(context, "luna/d1/photos", "image:1:2:3"))
        assertNull(BackupPrefs.driveId(context))
        assertEquals(0L, BackupPrefs.lastBackupAt(context))
    }

    @Test
    fun aBlankTokenCountsAsSignedOut() {
        BackupPrefs.saveSession(context, "http://luna.local", "   ", "max")
        assertFalse(BackupPrefs.signedIn(context))
    }

    @Test
    fun theFolderIsStoredWithoutSurroundingSlashesOrSpaces() {
        BackupPrefs.setFolderPrefix(context, " /Phone/Camera/ ")
        assertEquals("Phone/Camera", BackupPrefs.folderPrefix(context))
        BackupPrefs.setFolderPrefix(context, "/")
        assertEquals("", BackupPrefs.folderPrefix(context))
    }

    @Test
    fun theDestinationReadsInPlainWords() {
        assertEquals("Drive · Drive root", BackupPrefs.destinationLabel(context))
        BackupPrefs.setDrive(context, "d1", "Photos")
        assertEquals("Photos · Drive root", BackupPrefs.destinationLabel(context))
        BackupPrefs.setFolderPrefix(context, "Camera")
        assertEquals("Photos · Camera", BackupPrefs.destinationLabel(context))
        BackupPrefs.setDrive(context, "d1", "")
        assertEquals("Drive · Camera", BackupPrefs.destinationLabel(context))
    }

    @Test
    fun theSwitchesAndTimestampsStick() {
        BackupPrefs.setRequireUnmetered(context, false)
        BackupPrefs.setRequireCharging(context, false)
        BackupPrefs.setAskedBattery(context, true)
        BackupPrefs.markBackedUp(context, 99L)
        assertFalse(BackupPrefs.requireUnmetered(context))
        assertFalse(BackupPrefs.requireCharging(context))
        assertTrue(BackupPrefs.askedBattery(context))
        assertEquals(99L, BackupPrefs.lastBackupAt(context))
    }

    @Test
    fun withoutSecureStorageItFailsClosed() {
        BackupPrefs.storeFactory = { null }
        assertNull(BackupPrefs.token(context))
        assertFalse(BackupPrefs.signedIn(context))
        // Reads fall back to defaults and writes are dropped, never sent to a plain file.
        BackupPrefs.setBackupEnabled(context, false)
        assertTrue(BackupPrefs.backupEnabled(context))
        try {
            BackupPrefs.saveSession(context, "http://luna.local", "tok", "max")
            fail("saving a token with no secure storage must refuse")
        } catch (e: IllegalStateException) {
            assertTrue(e.message!!.contains("couldn't store the sign-in safely"))
        }
    }

    @Test
    fun eachFeatureKeepsItsOwnTargetAndSwitches() {
        val media = BackupTarget("d1", "Kitchen", "Photos", false)
        val contacts = BackupTarget("d1", "Kitchen", "Phone/Contacts", true)
        BackupPrefs.setTarget(context, BackupFeature.MEDIA, media)
        BackupPrefs.setTarget(context, BackupFeature.CONTACTS, contacts)

        assertEquals(media, BackupPrefs.target(context, BackupFeature.MEDIA))
        assertEquals(contacts, BackupPrefs.target(context, BackupFeature.CONTACTS))
        assertTrue(BackupPrefs.configured(context, BackupFeature.MEDIA))
        assertTrue(BackupPrefs.configured(context, BackupFeature.CONTACTS))

        BackupPrefs.setEnabled(context, BackupFeature.CONTACTS, false)
        assertTrue(BackupPrefs.enabled(context, BackupFeature.MEDIA))
        assertFalse(BackupPrefs.enabled(context, BackupFeature.CONTACTS))

        BackupPrefs.setRequireCharging(context, BackupFeature.MEDIA, false)
        assertFalse(BackupPrefs.requireCharging(context, BackupFeature.MEDIA))
        // Contacts default to charging off, media to charging on.
        assertFalse(BackupPrefs.requireCharging(context, BackupFeature.CONTACTS))
    }

    @Test
    fun mediaAndContactsHaveDifferentDefaultConstraints() {
        assertTrue(BackupPrefs.requireUnmetered(context, BackupFeature.MEDIA))
        assertTrue(BackupPrefs.requireCharging(context, BackupFeature.MEDIA))
        assertTrue(BackupPrefs.requireUnmetered(context, BackupFeature.CONTACTS))
        assertFalse(BackupPrefs.requireCharging(context, BackupFeature.CONTACTS))
    }

    @Test
    fun theWizardCanFinishWithNeitherFeatureConfigured() {
        BackupPrefs.setWizardDone(context, true)
        assertTrue(BackupPrefs.wizardDone(context))
        assertFalse(BackupPrefs.configured(context, BackupFeature.MEDIA))
        assertFalse(BackupPrefs.configured(context, BackupFeature.CONTACTS))
    }

    @Test
    fun anOldInstallMovesItsFlatKeysUnderMediaOnce() {
        val legacy = context.getSharedPreferences("legacy_backup", Context.MODE_PRIVATE)
        legacy.edit()
            .putBoolean("setup_complete", true)
            .putBoolean("backup_enabled", false)
            .putBoolean("require_unmetered", false)
            .putBoolean("require_charging", false)
            .putString("drive_id", "d1")
            .putString("drive_label", "Vault")
            .putString("folder_prefix", "Photos")
            .putLong("last_upload_completed_at", 99L)
            .apply()
        BackupPrefs.storeFactory = { legacy }

        assertTrue(BackupPrefs.wizardDone(context))
        assertTrue(BackupPrefs.configured(context, BackupFeature.MEDIA))
        assertFalse(BackupPrefs.enabled(context, BackupFeature.MEDIA))
        assertEquals(BackupTarget("d1", "Vault", "Photos", false), BackupPrefs.target(context, BackupFeature.MEDIA))
        assertFalse(BackupPrefs.requireUnmetered(context, BackupFeature.MEDIA))
        assertFalse(BackupPrefs.requireCharging(context, BackupFeature.MEDIA))
        assertEquals(99L, BackupPrefs.lastBackupAt(context, BackupFeature.MEDIA))

        // Later changes survive a second read; the migration ran once.
        BackupPrefs.setFolderPrefix(context, "Other")
        assertEquals("Other", BackupPrefs.folderPrefix(context))
    }

    @Test
    fun aTargetSurvivesTheJsonUsedForSavedInstanceState() {
        val target = BackupTarget("d1", "Kitchen", "Phone/Contacts", true)
        assertEquals(target, BackupTarget.fromJson(target.toJson()))
        assertEquals(null, BackupTarget.fromJson("{}"))
    }

    @Test
    fun aLegacySignedInSessionGetsANonceBackfilledOnce() {
        val prefs = context.getSharedPreferences("test_backup", Context.MODE_PRIVATE)
        prefs.edit()
            .putString("base_url", "http://luna.local")
            .putString("token", "legacy-token")
            .commit()
        assertNull(prefs.getString("session_nonce", null))

        val nonce = BackupPrefs.sessionNonce(context)
        assertTrue(!nonce.isNullOrBlank())
        assertEquals(nonce, BackupPrefs.sessionNonce(context))
        assertEquals(nonce, prefs.getString("session_nonce", null))
    }

    @Test
    fun aSignedOutSessionDoesNotGetANonce() {
        assertNull(BackupPrefs.sessionNonce(context))
        assertFalse(context.getSharedPreferences("test_backup", Context.MODE_PRIVATE).contains("session_nonce"))
    }

    @Test
    fun aRotatedTokenOnlySavesIntoItsOwnActiveSession() {
        BackupPrefs.saveSession(context, "http://luna.local", "first", "max")
        val firstNonce = BackupPrefs.sessionNonce(context)
        assertTrue(firstNonce != null)

        assertFalse(BackupPrefs.saveRotatedToken(context, "wrong", at = 10L, expectedNonce = "other"))
        assertEquals("first", BackupPrefs.token(context))
        assertTrue(BackupPrefs.saveRotatedToken(context, "second", at = 10L, expectedNonce = firstNonce))
        assertEquals("second", BackupPrefs.token(context))
        assertEquals(10L, BackupPrefs.tokenRotatedAt(context))

        BackupPrefs.clearSession(context)
        assertFalse(BackupPrefs.saveRotatedToken(context, "late", at = 20L, expectedNonce = firstNonce))
        assertNull(BackupPrefs.token(context))

        BackupPrefs.saveSession(context, "http://luna.local", "new-session", "max")
        assertFalse(BackupPrefs.saveRotatedToken(context, "stale", at = 30L, expectedNonce = firstNonce))
        assertEquals("new-session", BackupPrefs.token(context))

        BackupPrefs.signOutForReconnect(context, firstNonce)
        assertEquals("new-session", BackupPrefs.token(context))
        assertFalse(BackupPrefs.needsReconnect(context))

        BackupPrefs.signOutForReconnect(context, BackupPrefs.sessionNonce(context))
        assertFalse(BackupPrefs.signedIn(context))
        assertTrue(BackupPrefs.needsReconnect(context))
    }

    @Test
    fun signingOutForReconnectWhenSignedOutIsANoOp() {
        val prefs = context.getSharedPreferences("test_backup", Context.MODE_PRIVATE)
        assertFalse(BackupPrefs.signOutForReconnect(context))
        assertFalse(BackupPrefs.needsReconnect(context))
        assertFalse(prefs.contains("needs_reconnect"))

        BackupPrefs.saveSession(context, "http://luna.local", "tok", "max")
        BackupPrefs.clearSession(context)
        assertFalse(BackupPrefs.signOutForReconnect(context))
        assertFalse(BackupPrefs.needsReconnect(context))
        assertFalse(prefs.contains("needs_reconnect"))
    }

    @Test
    fun contactsRememberTheirUploadStateWithoutTouchingMedia() {
        BackupPrefs.setTarget(context, BackupFeature.CONTACTS, BackupTarget("d1", "Kitchen", "Phone/Contacts", true))
        BackupPrefs.markContactsExported(context, "fingerprint", 123L)
        BackupPrefs.markContactsUploaded(context, "hash", 456L)

        assertEquals("fingerprint", BackupPrefs.contactsFingerprint(context))
        assertEquals(123L, BackupPrefs.contactsLastExportAt(context))
        assertEquals("hash", BackupPrefs.contactsUploadHash(context))
        assertEquals(456L, BackupPrefs.lastBackupAt(context, BackupFeature.CONTACTS))
        assertEquals(0L, BackupPrefs.lastBackupAt(context, BackupFeature.MEDIA))
    }
}
