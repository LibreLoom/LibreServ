package net.plainskill.luna

import android.Manifest
import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The setup screen asks for what is missing, and for nothing else. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class MediaPermissionAskTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    private fun allow(vararg permissions: String) {
        shadowOf(context as Application).grantPermissions(*permissions)
    }

    private fun asked(): List<String> = BackupConfig.mediaPermissionsToAsk(context).toList()

    @Test
    fun nothingAllowedAsksForPhotosAndLocation() {
        val asked = asked()
        assertTrue(asked.contains(Manifest.permission.READ_MEDIA_IMAGES))
        assertTrue(asked.contains(Manifest.permission.READ_MEDIA_VIDEO))
        assertTrue(asked.contains(Manifest.permission.ACCESS_MEDIA_LOCATION))
    }

    @Test
    fun everythingAllowedAsksForNothing() {
        allow(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        assertTrue(asked().isEmpty())
    }

    @Test
    fun photosWithoutLocationAskForLocationOnly() {
        allow(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
        assertEquals(listOf(Manifest.permission.ACCESS_MEDIA_LOCATION), asked())
    }

    @Test
    fun imagesWithoutVideoAskForVideoOnly() {
        allow(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.ACCESS_MEDIA_LOCATION)
        assertEquals(listOf(Manifest.permission.READ_MEDIA_VIDEO), asked())
    }
}
