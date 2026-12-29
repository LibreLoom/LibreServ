package net.plainskill.luna

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class BackupNotificationsTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()
    private val manager: NotificationManager get() = context.getSystemService(NotificationManager::class.java)

    private fun grantNotifications() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    }

    @Before
    fun setUp() {
        grantNotifications()
        BackupNotifications.ensureChannels(context)
    }

    @Test
    fun aStopNamesMediaAndOnlyAlertsOnce() {
        val notifier = BackupNotifications(context)
        val message = "Vault is not connected. Ask an Admin to connect or unlock it on Luna's Files page, then tap Back up now."
        notifier.showStopped(message)

        val note = shadowOf(manager).getAllNotifications().single()
        assertEquals("Media backup stopped", note.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals(message, note.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        assertTrue((note.flags and Notification.FLAG_ONLY_ALERT_ONCE) != 0)

        notifier.clearStopped()
        assertTrue(shadowOf(manager).getAllNotifications().isEmpty())
    }

    @Test
    fun progressNamesMedia() {
        BackupNotifications(context).showProgress(2)

        val note = shadowOf(manager).getAllNotifications().single()
        assertEquals("Copying media to Luna", note.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals("Copying 2 items to Luna…", note.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    }
}
