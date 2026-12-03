package net.plainskill.luna

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ContactsSidecarTest {
    private fun sidecar() = ContactsSidecar(
        schema = 1,
        app = "luna-android/0.0.3",
        device = "Pixel 8",
        exportedAt = 1_764_580_440,
        contacts = 412,
        bytes = 25_165_824,
        sha256 = "a".repeat(64),
        photos = true,
    )

    @Test
    fun aSidecarRoundTripsWithItsExactFields() {
        val text = sidecar().toJson()
        val parsed = ContactsSidecar.parse(text)
        assertEquals(sidecar(), parsed)
        assertTrue(text.contains("\"exported_at\":\"2025-12-01T09:14:00Z\""))
        assertTrue(text.contains("\"schema\":1"))
        assertTrue(text.contains("\"photos\":true"))
    }

    @Test
    fun aMissingOrFutureSchemaIsNotTrusted() {
        val text = sidecar().toJson()
        assertNull(ContactsSidecar.parse(text.replace("\"schema\":1", "\"schema\":2")))
        assertNull(ContactsSidecar.parse(text.replace("\"schema\":1", "\"schema\":0")))
        assertNull(ContactsSidecar.parse("{}"))
        assertNull(ContactsSidecar.parse("not json"))
    }

    @Test
    fun aBadHashOrDateMakesTheSidecarUnusable() {
        val text = sidecar().toJson()
        assertNull(ContactsSidecar.parse(text.replace("a".repeat(64), "abc")))
        assertNull(ContactsSidecar.parse(text.replace("2025-12-01T09:14:00Z", "yesterday")))
        assertNull(ContactsSidecar.parse(text.replace("\"device\":\"Pixel 8\"", "\"device\":\" \"")))
    }

    @Test
    fun aCopyWithNoPhotosSurvivesTheRoundTrip() {
        val parsed = ContactsSidecar.parse(sidecar().copy(photos = false).toJson())
        assertEquals(false, parsed?.photos)
    }

    @Test
    fun aCopyPassedBetweenScreensSurvivesItsJson() {
        val copy = ContactsCopy(
            driveId = "d1",
            driveLabel = "Kitchen",
            folder = "Phone/Contacts",
            vcfPath = "Phone/Contacts/contacts.vcf",
            sidecar = sidecar(),
            modified = 123L,
            isPrivate = true,
            fileBytes = 456L,
        )
        assertEquals(copy, ContactsCopy.fromJson(copy.toJson()))
        assertEquals(null, ContactsCopy.fromJson("{}"))
    }
}
