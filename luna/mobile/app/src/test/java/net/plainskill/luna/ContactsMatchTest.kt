package net.plainskill.luna

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ContactsMatchTest {
    private val us = "US"

    private fun indexWith(vararg contacts: Pair<Long, String>): ContactIndex {
        val index = ContactIndex()
        for ((id, number) in contacts) {
            index.phones.getOrPut(ContactMatch.normalizePhone(number, us)) { HashSet() }.add(id)
        }
        return index
    }

    @Test
    fun theSameNumberWrittenDifferentlyNormalisesToOneKey() {
        val a = ContactMatch.normalizePhone("(202) 555-0101", us)
        val b = ContactMatch.normalizePhone("2025550101", us)
        val c = ContactMatch.normalizePhone("+1 202 555 0101", us)
        assertEquals(a, b)
        assertEquals(a, c)
    }

    @Test
    fun aShortNumberMatchesOnlyItsExactDigits() {
        val short = ContactMatch.normalizePhone("12345", us)
        assertEquals(short, ContactMatch.normalizePhone("123-45", us))
        assertTrue(short != ContactMatch.normalizePhone("123456", us))
        assertTrue(short != ContactMatch.normalizePhone("1234567", us))
    }

    @Test
    fun emailsAreTrimmedAndLowercased() {
        assertEquals("ada@example.com", ContactMatch.normalizeEmail("  Ada@Example.COM "))
    }

    @Test
    fun zeroOneAndSeveralExistingContactsAreDistinguished() {
        val card = ContactCard(phones = listOf(ContactValue("(202) 555-0101")))
        assertTrue(indexWith().matches(card, us).isEmpty())
        assertEquals(setOf(1L), indexWith(1L to "202 555 0101").matches(card, us))
        assertEquals(
            setOf(1L, 2L),
            indexWith(1L to "202 555 0101", 2L to "(202) 555-0101").matches(card, us),
        )
    }

    @Test
    fun aNameAloneIsNeverAMatch() {
        val index = ContactIndex()
        val card = ContactCard(formattedName = "Ada Lovelace", givenName = "Ada", familyName = "Lovelace")
        assertTrue(index.matches(card, us).isEmpty())
        assertTrue(!card.canMatch)
    }

    @Test
    fun aSharedLandlineFindsTheOnePersonWhoHasIt() {
        val index = indexWith(7L to "555-0142")
        val mom = ContactCard(formattedName = "Mom", phones = listOf(ContactValue("(555) 0142")))
        assertEquals(setOf(7L), index.matches(mom, us))
    }

    @Test
    fun aMergeAddsOnlyTheValuesTheContactIsMissing() {
        val index = ContactIndex()
        val phone = "(202) 555-0101"
        index.phones.getOrPut(ContactMatch.normalizePhone(phone, us)) { HashSet() }.add(1L)
        index.emails.getOrPut("ada@example.com") { HashSet() }.add(1L)
        index.values.getOrPut(1L) { HashSet() }.add(
            ContactMatch.normalizeAddress(ContactAddress(street = "12 Main Street", locality = "London")),
        )
        index.hasPhoto.add(1L)
        index.raws[1L] = mutableListOf(11L)

        val card = ContactCard(
            formattedName = "Ada",
            phones = listOf(ContactValue(phone)),
            emails = listOf(ContactValue("ADA@example.com"), ContactValue("new@example.com")),
            addresses = listOf(
                ContactAddress(street = "12 Main Street", locality = "London"),
                ContactAddress(street = "99 New Road", locality = "Paris"),
            ),
            websites = listOf(ContactValue("https://ada.example")),
            photo = byteArrayOf(1, 2, 3),
            organization = "Engines",
            note = "A note",
            birthday = "1815-12-10",
        )

        val missing = ContactMatch.missing(card, 1L, index, us)
        assertNotNull(missing)
        missing!!
        assertEquals(listOf("new@example.com"), missing.emails.map { it.value })
        assertTrue(missing.phones.isEmpty())
        assertEquals(1, missing.addresses.size)
        assertEquals("99 New Road", missing.addresses.single().street)
        assertEquals(1, missing.websites.size)
        assertNull("a photo is never replaced", missing.photo)
        assertNull("names are never merged", missing.formattedName)
        assertNull("notes are never merged", missing.note)
        assertNull("a birthday is never merged", missing.birthday)
        assertNull("an organization is never merged", missing.organization)
    }

    @Test
    fun aMergeWithNothingMissingIsNull() {
        val index = ContactIndex()
        val card = ContactCard(
            phones = listOf(ContactValue("2025550101")),
            emails = listOf(ContactValue("ada@example.com")),
        )
        index.phones.getOrPut(ContactMatch.normalizePhone("2025550101", us)) { HashSet() }.add(3L)
        index.emails.getOrPut("ada@example.com") { HashSet() }.add(3L)
        assertNull(ContactMatch.missing(card, 3L, index, us))
    }

    @Test
    fun duplicatesInsideOneCopyCollapseWhenTheyShareAKey() {
        val first = ContactCard(
            formattedName = "Ada",
            phones = listOf(ContactValue("2025550101")),
            emails = listOf(ContactValue("ada@example.com")),
        )
        val second = ContactCard(
            formattedName = "A. Lovelace",
            phones = listOf(ContactValue("(202) 555-0101")),
            emails = listOf(ContactValue("second@example.com")),
            photo = byteArrayOf(9),
        )
        assertTrue(ContactMatch.sharesKey(first, second, us))
        val merged = ContactsRestore.mergeCards(first, second)
        assertEquals("Ada", merged.formattedName)
        assertEquals(1, merged.phones.size)
        assertEquals(listOf("ada@example.com", "second@example.com"), merged.emails.map { it.value })
        assertEquals(1, merged.photo?.size)
    }

    @Test
    fun aNewContactIsIndexedSoLaterCardsMergeIntoIt() {
        val index = ContactIndex()
        val card = ContactCard(phones = listOf(ContactValue("2025550101")))
        index.add(42L, 420L, card, us)
        assertEquals(setOf(42L), index.matches(card, us))
        assertEquals(listOf(420L), index.raws[42L])
    }
}
