package net.plainskill.luna

import android.app.Activity
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class SessionGateTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun usePlainStore() {
        BackupPrefs.storeFactory = { it.getSharedPreferences("test_session_gate", Context.MODE_PRIVATE) }
        BackupPrefs.clearSession(context)
    }

    @After
    fun resetStore() {
        BackupPrefs.clearSession(context)
        BackupPrefs.storeFactory = { null }
    }

    private fun unauthorized(stale: Boolean = false, nonce: String? = "current") =
        LunaApi.ApiException(
            401,
            "This app needs to sign in again.",
            stale = stale,
            sessionNonce = nonce,
        )

    @Test
    fun onlyARejectionFromTheCurrentSessionReturnsToSignIn() {
        assertTrue(isCurrentSessionRejection(unauthorized(), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(nonce = "old"), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(stale = true), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(nonce = null), "current"))
        assertFalse(isCurrentSessionRejection(LunaApi.ApiException(403, "Not allowed."), "current"))
        assertFalse(isCurrentSessionRejection(java.io.IOException("offline"), "current"))
    }

    @Test
    fun aCallbackThatAlreadyClearedTheSessionStillReturnsToSignIn() {
        BackupPrefs.saveSession(context, "http://luna.local", "tok", "max")
        val nonce = BackupPrefs.sessionNonce(context)
        // LunaApi.onReconnectNeeded signs out before the caller sees the 401.
        assertTrue(BackupPrefs.signOutForReconnect(context, nonce))
        assertFalse(BackupPrefs.signedIn(context))
        assertTrue(BackupPrefs.needsReconnect(context))

        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        assertTrue(activity.returnToSignInOnAuthError(unauthorized(nonce = nonce)))

        assertTrue(activity.isFinishing)
        val started = shadowOf(activity).nextStartedActivity
        assertEquals(LoginActivity::class.java.name, started.component?.className)
        assertTrue(started.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP != 0)
        assertFalse(BackupPrefs.signedIn(context))
        assertTrue(BackupPrefs.needsReconnect(context))
    }

    @Test
    fun aStaleRejectionDoesNotReturnToSignInAfterAReconnectSignOut() {
        BackupPrefs.saveSession(context, "http://luna.local", "tok", "max")
        val nonce = BackupPrefs.sessionNonce(context)
        assertTrue(BackupPrefs.signOutForReconnect(context, nonce))

        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        assertTrue(activity.returnToSignInOnAuthError(unauthorized(stale = true, nonce = nonce)))

        assertFalse(activity.isFinishing)
        assertNull(shadowOf(activity).nextStartedActivity)
    }
}
