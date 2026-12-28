package net.plainskill.luna

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class TokenRotatorTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        BackupPrefs.storeFactory = { it.getSharedPreferences("test_rotator", Context.MODE_PRIVATE) }
        BackupPrefs.clearSession(context)
        BackupProgress.clear()
        TokenRotator.clock = { 0L }
        TokenRotator.rotate = { _, _ -> "new-tok" }
    }

    @After
    fun tearDown() {
        BackupPrefs.clearSession(context)
        BackupProgress.clear()
        BackupPrefs.storeFactory = { null }
        TokenRotator.clock = { System.currentTimeMillis() }
        TokenRotator.rotate = { url, token -> LunaApi.rotateToken(url, token) }
    }

    private fun signIn() {
        BackupPrefs.saveSession(context, "http://luna.local", "tok", "max")
        BackupPrefs.saveRotatedToken(context, "tok", at = 0L)
    }

    @Test
    fun appStartAlwaysAsksLunaToRotateEvenWithinTheHour() {
        signIn()
        val calls = ArrayList<String>()
        TokenRotator.rotate = { _, token -> calls += token; "new-tok" }
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS - 1L }
        assertEquals(
            TokenRotator.Outcome.ROTATED,
            TokenRotator.rotateIfDue(context, force = true).outcome,
        )
        assertEquals(listOf("tok"), calls)
        assertEquals("new-tok", BackupPrefs.token(context))
        assertEquals(TokenRotator.MIN_SPACING_MS - 1L, BackupPrefs.tokenRotatedAt(context))
    }

    @Test
    fun appStartLeavesTheCredentialAloneWhenLunaDeclinesToRotate() {
        signIn()
        val calls = ArrayList<String>()
        TokenRotator.rotate = { _, token -> calls += token; null }
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS - 1L }
        assertEquals(
            TokenRotator.Outcome.NOT_DUE,
            TokenRotator.rotateIfDue(context, force = true).outcome,
        )
        assertEquals(listOf("tok"), calls)
        assertEquals("tok", BackupPrefs.token(context))
        assertEquals(0L, BackupPrefs.tokenRotatedAt(context))
    }

    @Test
    fun thePeriodicRotationWaitsTwentyFourHoursWithoutAForce() {
        signIn()
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS - 1L }
        assertEquals(
            TokenRotator.Outcome.TOO_SOON,
            TokenRotator.rotateIfDue(context, force = false).outcome,
        )
        TokenRotator.clock = { TokenRotator.ROTATE_INTERVAL_MS - 1L }
        assertEquals(
            TokenRotator.Outcome.NOT_DUE,
            TokenRotator.rotateIfDue(context, force = false).outcome,
        )
        TokenRotator.clock = { TokenRotator.ROTATE_INTERVAL_MS + 1L }
        assertEquals(
            TokenRotator.Outcome.ROTATED,
            TokenRotator.rotateIfDue(context, force = false).outcome,
        )
    }

    @Test
    fun theTokenIsUpdatedInPlaceWithoutTouchingSetupState() {
        signIn()
        BackupPrefs.setSetupComplete(context, true)
        val target = BackupTarget("d1", "Photos", "Camera", false)
        BackupPrefs.setTarget(context, BackupFeature.MEDIA, target)
        TokenRotator.rotate = { _, _ -> "rotated-tok" }
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS + 1L }
        assertEquals(
            TokenRotator.Outcome.ROTATED,
            TokenRotator.rotateIfDue(context, force = true).outcome,
        )
        assertEquals("rotated-tok", BackupPrefs.token(context))
        assertTrue(BackupPrefs.setupComplete(context))
        assertEquals(target, BackupPrefs.target(context, BackupFeature.MEDIA))
    }

    @Test
    fun reuseMarksThePhoneForReconnect() {
        signIn()
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS + 1L }
        TokenRotator.rotate = { _, _ ->
            throw LunaApi.ApiException(401, "This app needs to sign in again.", reuseDetected = true)
        }
        val result = TokenRotator.rotateIfDue(context, force = true)
        assertEquals(TokenRotator.Outcome.REUSE, result.outcome)
        assertTrue(BackupPrefs.needsReconnect(context))
        assertFalse(BackupPrefs.signedIn(context))
    }

    @Test
    fun aGenericFailureIsRetriedWithoutSigningOut() {
        signIn()
        TokenRotator.clock = { TokenRotator.MIN_SPACING_MS + 1L }
        TokenRotator.rotate = { _, _ -> throw java.io.IOException("offline") }
        val result = TokenRotator.rotateIfDue(context, force = true)
        assertEquals(TokenRotator.Outcome.FAILED, result.outcome)
        assertEquals("tok", BackupPrefs.token(context))
        assertTrue(!BackupPrefs.needsReconnect(context))
    }

    @Test
    fun thePeriodicRotationSkipsWhileABackupIsRunning() {
        signIn()
        TokenRotator.clock = { TokenRotator.ROTATE_INTERVAL_MS + 1L }
        BackupProgress.set(true, "Copying media to Luna")
        assertEquals(
            TokenRotator.Outcome.BUSY,
            TokenRotator.rotateIfDue(context, force = false).outcome,
        )
        BackupProgress.idle()
        assertEquals(
            TokenRotator.Outcome.ROTATED,
            TokenRotator.rotateIfDue(context, force = false).outcome,
        )
    }

    @Test
    fun appStartRotationStillRunsWhileABackupIsRunning() {
        signIn()
        TokenRotator.clock = { 5_000L }
        BackupProgress.set(true, "Copying media to Luna")
        assertEquals(
            TokenRotator.Outcome.ROTATED,
            TokenRotator.rotateIfDue(context, force = true).outcome,
        )
    }

    @Test
    fun aRotationFinishingAfterLogoutDoesNotRestoreTheCredential() {
        signIn()
        TokenRotator.clock = { 5_000L }
        TokenRotator.rotate = { _, _ ->
            BackupPrefs.clearSession(context)
            "late-tok"
        }
        val result = TokenRotator.rotateIfDue(context, force = true)
        assertEquals(TokenRotator.Outcome.NOT_SIGNED_IN, result.outcome)
        assertFalse(BackupPrefs.signedIn(context))
    }

    @Test
    fun doesNothingWhenSignedOut() {
        assertEquals(
            TokenRotator.Outcome.NOT_SIGNED_IN,
            TokenRotator.rotateIfDue(context, force = true).outcome,
        )
    }
}
