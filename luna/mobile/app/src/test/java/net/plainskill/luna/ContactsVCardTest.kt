package net.plainskill.luna

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream

class ContactsVCardTest {

    private fun read(text: String): List<ContactCard> {
        val out = ArrayList<ContactCard>()
        ContactsVCard.readCards(ByteArrayInputStream(text.toByteArray(Charsets.UTF_8))) { out.add(it) }
        return out
    }

    @Test
    fun readsTheProvidersVcard30ExportWithPhotosAndFoldedLines() {
        val text = """
            BEGIN:VCARD
            VERSION:3.0
            FN:Ada Lovelace
            N:Lovelace;Ada;Augusta;Countess;
            TEL;TYPE=CELL:+44 20 7946 0958
            TEL;TYPE=WORK:+44 20 7946 0959
            EMAIL;TYPE=INTERNET:ada@example.com
            ADR;TYPE=HOME:;;12 St James's Square;London;;SW1Y 4LB;United Kingdom
            ORG:Analytical Engines Ltd
            TITLE:Mathematician
            NOTE:A long note that is 
             folded onto a second line
            URL:https://example.com/ada
            IMPP;TYPE=SKYPE:skype:ada.lovelace
            BDAY:1815-12-10
            NICKNAME:Enchantress of Number
            PHOTO;ENCODING=b;TYPE=JPEG:AQIDBA==
            END:VCARD
        """.trimIndent().replace("\n", "\r\n")

        val card = read(text).single()
        assertEquals("Ada Lovelace", card.formattedName)
        assertEquals("Ada", card.givenName)
        assertEquals("Lovelace", card.familyName)
        assertEquals("Augusta", card.middleName)
        assertEquals("Countess", card.prefix)
        assertEquals(2, card.phones.size)
        assertEquals("+44 20 7946 0958", card.phones[0].value)
        assertEquals("cell", card.phones[0].type)
        assertEquals("ada@example.com", card.emails.single().value)
        assertEquals("12 St James's Square", card.addresses.single().street)
        assertEquals("London", card.addresses.single().locality)
        assertEquals("SW1Y 4LB", card.addresses.single().postalCode)
        assertEquals("Analytical Engines Ltd", card.organization)
        assertEquals("Mathematician", card.title)
        assertEquals("A long note that is folded onto a second line", card.note)
        assertEquals("https://example.com/ada", card.websites.single().value)
        assertEquals("ada.lovelace", card.ims.single().value)
        assertEquals("skype", card.ims.single().type)
        assertEquals("1815-12-10", card.birthday)
        assertEquals("Enchantress of Number", card.nickname)
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), card.photo)
    }

    @Test
    fun readsAnOlderVcard21WithQuotedPrintableText() {
        val text = """
            BEGIN:VCARD
            VERSION:2.1
            N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen
            FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BCller
            TEL;CELL:+49 30 123456
            NOTE;ENCODING=QUOTED-PRINTABLE:Gr=C3=BC=C3=9Fe aus Berlin
            END:VCARD
        """.trimIndent().replace("\n", "\r\n")

        val card = read(text).single()
        assertEquals("Jürgen Müller", card.formattedName)
        assertEquals("Jürgen", card.givenName)
        assertEquals("Müller", card.familyName)
        assertEquals("Grüße aus Berlin", card.note)
        assertEquals("+49 30 123456", card.phones.single().value)
    }

    @Test
    fun aCardWithOnlyANumberStillHasAUsefulNameAndCanMatch() {
        val card = read(
            """
            BEGIN:VCARD
            VERSION:3.0
            TEL:+1 555 0100
            END:VCARD
            """.trimIndent().replace("\n", "\r\n"),
        ).single()
        assertNull(card.formattedName)
        assertEquals("+1 555 0100", card.displayName)
        assertTrue(card.canMatch)
    }

    @Test
    fun aCardWithOnlyANameCanNeverMatchButIsStillRead() {
        val card = read(
            """
            BEGIN:VCARD
            VERSION:3.0
            FN:Someone With No Number
            END:VCARD
            """.trimIndent().replace("\n", "\r\n"),
        ).single()
        assertEquals("Someone With No Number", card.displayName)
        assertTrue(!card.canMatch)
    }

    @Test
    fun readsEveryCardInAMultiVcardFile() {
        val text = (
            "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:First\r\nTEL:1111111\r\nEND:VCARD\r\n" +
                "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Second\r\nTEL:2222222\r\nEND:VCARD\r\n"
            )
        val cards = read(text)
        assertEquals(listOf("First", "Second"), cards.map { it.formattedName })
    }
}
