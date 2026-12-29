package net.plainskill.luna

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class LunaApiParseTest {
    @Test
    fun parseUserReadsUsernameAndDisplayName() {
        val user = LunaApi.parseUser(
            """{"id":"u1","username":"max","display_name":"Max Mustermann","role":"admin"}"""
        )
        assertEquals("u1", user.id)
        assertEquals("max", user.username)
        assertEquals("Max Mustermann", user.displayName)
    }

    @Test
    fun parseUserFallsBackToTheUsernameWithoutADisplayName() {
        val user = LunaApi.parseUser("""{"id":"u1","username":"max","display_name":"  "}""")
        assertEquals("max", user.displayName)
    }

    @Test
    fun parseUserRejectsNullBody() {
        try {
            LunaApi.parseUser("null")
            fail("expected unauthorized")
        } catch (e: LunaApi.ApiException) {
            assertEquals(401, e.code)
        }
    }

    @Test
    fun parseDrivesSkipsBrokenRows() {
        val drives = LunaApi.parseDrives(
            """[{"id":"d1","label":"Photos"},{"label":"no-id"},{"id":"d2","label":""}]"""
        )
        assertEquals(2, drives.size)
        assertEquals("Photos", drives[0].label)
        assertEquals("d2", drives[1].label)
    }

    @Test
    fun parseDrivesNamesWhyADriveCannotHoldFiles() {
        val drives = LunaApi.parseDrives(
            """[{"id":"a","label":"Photos","state":"as_is","mounted":true,"formatting":false,"writable":true},
               {"id":"b","label":"Vault","state":"missing","mounted":false,"encrypted":true,"writable":true},
               {"id":"c","label":"Spare","state":"missing","mounted":false,"writable":true},
               {"id":"d","label":"Shared","mounted":true,"writable":false},
               {"id":"e","label":"Wiping","mounted":true,"formatting":true,"writable":true},
               {"id":"f","label":"Old Luna"}]"""
        )
        assertEquals(listOf(null, "not connected", "not connected", "read only for you", "being erased", null), drives.map { it.unavailable })
        assertEquals(
            listOf(
                LunaApi.DriveState.READY,
                LunaApi.DriveState.DISCONNECTED,
                LunaApi.DriveState.DISCONNECTED,
                LunaApi.DriveState.READ_ONLY,
                LunaApi.DriveState.ERASING,
                LunaApi.DriveState.READY,
            ),
            drives.map { it.state },
        )
        assertEquals("Vault (not connected)", drives[1].displayName)
        assertEquals("Photos", drives[0].displayName)
    }

    @Test
    fun theFirstUsableDriveIsNotDisconnected() {
        val drives = LunaApi.parseDrives(
            """[{"id":"a","label":"Vault","state":"missing","mounted":false},{"id":"b","label":"Photos","mounted":true}]"""
        )
        assertEquals("b", drives.first { it.unavailable == null }.id)
    }

    @Test
    fun anUnavailableDriveSaysWhatActuallyFixesIt() {
        val drives = LunaApi.parseDrives(
            """[{"id":"a","label":"Vault","state":"missing","mounted":false},
               {"id":"b","label":"Spare","mounted":false},
               {"id":"c","label":"Wiping","formatting":true,"mounted":true},
               {"id":"d","label":"Shared","writable":false},
               {"id":"e","label":"Photos","mounted":true,"writable":true}]"""
        )
        assertEquals(listOf(
            "Vault is not connected. Ask an Admin to connect or unlock it on Luna's Files page, then tap Back up now.",
            "Spare is not connected. Ask an Admin to connect or unlock it on Luna's Files page, then tap Back up now.",
            "Luna is erasing the drive Wiping. Wait for it to finish, then tap Back up now.",
            "You can't save to Shared. Ask an Admin for Write on it.",
        ), drives.dropLast(1).map { it.unavailableHelp })
        assertEquals(null, drives.last().unavailableHelp)
    }

    @Test
    fun namePartsLoseOnlyTheCharactersADriveRefuses() {
        assertEquals("a_b_c_d_e_f_g_h_i", LunaApi.safeNamePart("a:b*c?d\"e<f>g|h\\i"))
        assertEquals("IMG_2024 (1)-é.x", LunaApi.safeNamePart("IMG_2024 (1)-é.x"))
    }

    @Test
    fun refusedFilesAreSummedUpInPlainWords() {
        assertEquals(
            "1 photo or video couldn't be saved to Luna and was skipped. Rename it.",
            LunaApi.refusedSummary(1, "Rename it."),
        )
        assertEquals(
            "3 photos and videos couldn't be saved to Luna and were skipped.",
            LunaApi.refusedSummary(3, ""),
        )
    }

    @Test
    fun parseFilesKeepsDirsAndFiles() {
        val entries = LunaApi.parseFiles(
            """[{"name":"Family","kind":"dir"},{"name":"pic.jpg","kind":"file"},{"name":"","kind":"dir"}]"""
        )
        assertEquals(2, entries.size)
        assertEquals("Family", entries[0].name)
        assertEquals(true, entries[0].isDir)
        assertEquals("pic.jpg", entries[1].name)
        assertEquals(false, entries[1].isDir)
    }

    @Test
    fun parseFilesMarksPrivateFolders() {
        val entries = LunaApi.parseFiles(
            """[{"name":"Letters","kind":"dir","private":true},{"name":"Family","kind":"dir"}]"""
        )
        assertEquals(true, entries[0].isPrivate)
        assertEquals(false, entries[1].isPrivate)
    }

    @Test
    fun parseFilesReadsTheSizeAndModificationTime() {
        val entries = LunaApi.parseFiles(
            """[{"name":"contacts.vcf","kind":"file","size":25165824,"modified":1764580440}]"""
        )
        assertEquals(25_165_824L, entries.single().size)
        assertEquals(1_764_580_440L, entries.single().modified)
    }

    @Test
    fun searchHitsKeepTheDriveParentAndFullPath() {
        val hits = LunaApi.parseSearchHits(
            """{"hits":[
                {"drive_id":"d1","parent":"Phone/Contacts","name":"contacts.vcf",
                 "path":"Phone/Contacts/contacts.vcf","kind":"file","size":100,"modified":1764580440,"private":true},
                {"drive_id":"","parent":"x","name":"ignored.vcf"},
                {"drive_id":"d2","parent":"","name":"at-root.vcf","kind":"file","in_private":true}
            ]}"""
        )
        assertEquals(2, hits.size)
        assertEquals("Phone/Contacts", hits[0].parent)
        assertEquals("Phone/Contacts/contacts.vcf", hits[0].path)
        assertEquals(100L, hits[0].size)
        assertTrue(hits[0].isPrivate)
        assertEquals("at-root.vcf", hits[1].path)
        assertTrue(hits[1].inPrivate)
    }

    @Test
    fun aBrokenSearchAnswerIsAnEmptyListNotACrash() {
        assertEquals(0, LunaApi.parseSearchHits("not json").size)
        assertEquals(0, LunaApi.parseSearchHits("{}").size)
    }

    @Test
    fun joinPathSkipsBlanksAndSlashes() {
        assertEquals("2026/08", LunaApi.joinPath("", "2026/08"))
        assertEquals("Photos/2026/08", LunaApi.joinPath("Photos", "2026/08"))
        assertEquals("Photos/2026/08", LunaApi.joinPath("/Photos/", "/2026/08/"))
        assertEquals("", LunaApi.joinPath("", "/", "  "))
    }

    @Test
    fun parentPathWalksUp() {
        assertEquals("Photos", LunaApi.parentPath("Photos/Family"))
        assertEquals("", LunaApi.parentPath("Photos"))
        assertEquals("", LunaApi.parentPath(""))
        assertEquals("a/b", LunaApi.parentPath("/a/b/c/"))
    }

    @Test
    fun parseDrivesEmptyReturnsEmptyList() {
        val drives = LunaApi.parseDrives("[]")
        assertEquals(0, drives.size)
    }
}
