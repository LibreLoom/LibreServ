package net.plainskill.luna

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class LoginActivityTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun usePlainStore() {
        BackupPrefs.storeFactory = { it.getSharedPreferences("test_login", Context.MODE_PRIVATE) }
        BackupPrefs.clearSession(context)
    }

    @After
    fun resetStore() {
        BackupPrefs.clearSession(context)
        BackupPrefs.storeFactory = { null }
    }

    @Test
    fun aMalformedPairLinkShowsAnErrorInsteadOfReturningSilently() {
        val intent = Intent(
            Intent.ACTION_VIEW,
            Uri.parse("luna://pair?url=http%3A%2F%2Fluna.local"),
        )
        val activity = Robolectric.buildActivity(LoginActivity::class.java, intent).setup().get()
        val status = activity.findViewById<TextView>(R.id.loginStatus)
        assertEquals(
            "That didn't include a Luna address and code. Try again in Luna.",
            status.text.toString(),
        )
    }
}
