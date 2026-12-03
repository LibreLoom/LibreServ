package net.plainskill.luna

import android.content.Context
import android.net.Uri
import android.provider.ContactsContract
import ezvcard.VCard
import ezvcard.io.text.VCardReader
import ezvcard.property.Address
import ezvcard.property.Birthday
import ezvcard.property.Impp
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/** One phone number, email, website or IM handle with the vCard type it carried. */
data class ContactValue(val value: String, val type: String? = null)

data class ContactAddress(
    val poBox: String? = null,
    val extended: String? = null,
    val street: String? = null,
    val locality: String? = null,
    val region: String? = null,
    val postalCode: String? = null,
    val country: String? = null,
    val type: String? = null,
)

/** One vCard, reduced to what the phone can hold. */
data class ContactCard(
    val formattedName: String? = null,
    val givenName: String? = null,
    val familyName: String? = null,
    val middleName: String? = null,
    val prefix: String? = null,
    val suffix: String? = null,
    val phones: List<ContactValue> = emptyList(),
    val emails: List<ContactValue> = emptyList(),
    val addresses: List<ContactAddress> = emptyList(),
    val websites: List<ContactValue> = emptyList(),
    val ims: List<ContactValue> = emptyList(),
    val photo: ByteArray? = null,
    val organization: String? = null,
    val title: String? = null,
    val note: String? = null,
    val nickname: String? = null,
    /** `1990-05-04` or `--05-04`, ready for the phone's birthday column. */
    val birthday: String? = null,
) {
    /** The best name to show when this card is left alone or read aloud. */
    val displayName: String
        get() = formattedName?.trim()?.ifEmpty { null }
            ?: listOfNotNull(givenName, familyName).joinToString(" ").trim().ifEmpty { null }
            ?: nickname?.trim()?.ifEmpty { null }
            ?: organization?.trim()?.ifEmpty { null }
            ?: emails.firstOrNull()?.value?.ifEmpty { null }
            ?: phones.firstOrNull()?.value.orEmpty()

    /** True when a card has a key the phone can match on. */
    val canMatch: Boolean
        get() = phones.any { it.value.isNotBlank() } || emails.any { it.value.isNotBlank() }
}

/**
 * Reads and writes the provider's own vCard export. Reading uses ez-vcard, so
 * folded lines, quoted-printable, base64 photos and the vCard 2.1 files older
 * phones export all work. Writing is the multi-vCard provider URI, which
 * already includes photos.
 */
object ContactsVCard {
    data class Export(val contacts: Int, val bytes: Long, val sha256: String)

    fun countContacts(context: Context): Int {
        context.contentResolver.query(
            ContactsContract.Contacts.CONTENT_URI,
            arrayOf(ContactsContract.Contacts._ID),
            null,
            null,
            null,
        )?.use { return it.count }
        return 0
    }

    /**
     * Writes the phone's contacts to [dest] as UTF-8 vCard 3.0, hashing and
     * counting as it goes. The provider does the formatting; this never builds
     * a vCard by hand.
     */
    fun export(context: Context, dest: File): Export {
        val keys = ArrayList<String>()
        context.contentResolver.query(
            ContactsContract.Contacts.CONTENT_URI,
            arrayOf(ContactsContract.Contacts.LOOKUP_KEY),
            null,
            null,
            ContactsContract.Contacts._ID,
        )?.use { cursor ->
            val column = cursor.getColumnIndexOrThrow(ContactsContract.Contacts.LOOKUP_KEY)
            while (cursor.moveToNext()) {
                cursor.getString(column)?.takeIf { it.isNotBlank() }?.let { keys.add(it) }
            }
        } ?: throw IllegalStateException("This phone couldn't read your contacts. Try again.")

        val digest = MessageDigest.getInstance("SHA-256")
        val copy = VCardCopy(digest)
        dest.parentFile?.mkdirs()
        dest.outputStream().use { out ->
            var wroteAny = false
            for (chunk in keys.chunked(KEYS_PER_REQUEST)) {
                val joined = Uri.encode(chunk.joinToString(":"))
                val uri = Uri.withAppendedPath(ContactsContract.Contacts.CONTENT_MULTI_VCARD_URI, joined)
                context.contentResolver.openInputStream(uri)?.use { input ->
                    // Chunks are separate documents; never let two touch on one line.
                    if (wroteAny) copy.lineFeed(out)
                    copy.copy(input, out)
                    wroteAny = true
                } ?: throw IllegalStateException("This phone couldn't export your contacts. Try again.")
            }
            copy.finish(out)
        }
        return Export(
            contacts = copy.contacts,
            bytes = dest.length(),
            sha256 = digest.digest().joinToString("") { "%02x".format(it) },
        )
    }

    /**
     * A cheap hash of the contact rows. Null when the provider does not keep
     * `CONTACT_LAST_UPDATED_TIMESTAMP`; the daily full export is then the only
     * change check, as designed.
     */
    fun fingerprint(context: Context): String? {
        val projection = arrayOf(
            ContactsContract.Contacts._ID,
            ContactsContract.Contacts.LOOKUP_KEY,
            ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP,
        )
        val cursor = try {
            context.contentResolver.query(
                ContactsContract.Contacts.CONTENT_URI,
                projection,
                null,
                null,
                ContactsContract.Contacts._ID,
            )
        } catch (_: IllegalArgumentException) {
            // A provider without the timestamp column: export every run.
            return null
        }
        cursor?.use { rows ->
            val id = rows.getColumnIndex(ContactsContract.Contacts._ID)
            val key = rows.getColumnIndex(ContactsContract.Contacts.LOOKUP_KEY)
            val updated = rows.getColumnIndex(ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP)
            if (id < 0 || key < 0 || updated < 0) return null
            val digest = MessageDigest.getInstance("SHA-256")
            while (rows.moveToNext()) {
                val stamp = if (rows.isNull(updated)) 0L else rows.getLong(updated)
                // One zero means this provider cannot tell us what changed:
                // export every run rather than trust a fingerprint it can't keep.
                if (stamp <= 0L) return null
                digest.update(
                    "${rows.getLong(id)}\u0000${rows.getString(key).orEmpty()}\u0000$stamp\n"
                        .toByteArray(Charsets.UTF_8),
                )
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
        return null
    }

    /** The number of `BEGIN:VCARD` lines without parsing the whole file. */
    fun countInFile(file: File): Int {
        var count = 0
        file.inputStream().buffered().use { input ->
            var line = readLine(input)
            while (line != null) {
                if (line.startsWith("BEGIN:VCARD", ignoreCase = true)) count++
                line = readLine(input)
            }
        }
        return count
    }

    private fun readLine(input: InputStream): String? {
        val out = java.io.ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return if (out.size() == 0) null else String(out.toByteArray(), Charsets.UTF_8)
            if (b == '\n'.code) break
            if (b != '\r'.code) out.write(b)
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    /** Feeds every card to [onCard], one at a time. */
    fun readCards(input: InputStream, onCard: (ContactCard) -> Unit) {
        VCardReader(input).use { reader ->
            reader.defaultQuotedPrintableCharset = Charsets.UTF_8
            while (true) {
                val card = reader.readNext() ?: break
                onCard(convert(card))
            }
        }
    }

    internal fun convert(card: VCard): ContactCard {
        val name = card.structuredName
        val nicknameList = card.nickname?.values.orEmpty()
        val photo = card.photos.firstOrNull { it.data != null }?.data
        return ContactCard(
            formattedName = card.formattedName?.value?.trim()?.ifEmpty { null },
            givenName = name?.given?.trim()?.ifEmpty { null },
            familyName = name?.family?.trim()?.ifEmpty { null },
            middleName = name?.additionalNames?.joinToString(" ")?.trim()?.ifEmpty { null },
            prefix = name?.prefixes?.joinToString(" ")?.trim()?.ifEmpty { null },
            suffix = name?.suffixes?.joinToString(" ")?.trim()?.ifEmpty { null },
            phones = card.telephoneNumbers.mapNotNull { phone ->
                val number = phone.text?.trim()?.ifEmpty { null }
                    ?: phone.uri?.number?.trim()?.ifEmpty { null }
                    ?: return@mapNotNull null
                ContactValue(number, phone.types.firstOrNull()?.value)
            },
            emails = card.emails.mapNotNull { email ->
                email.value.trim().ifEmpty { null }?.let { ContactValue(it, email.types.firstOrNull()?.value) }
            },
            addresses = card.addresses.map { it.toContactAddress() },
            websites = card.urls.mapNotNull { url ->
                url.value.trim().ifEmpty { null }?.let { ContactValue(it, url.type) }
            },
            ims = card.impps.mapNotNull { it.toContactValue() },
            photo = photo,
            organization = card.organizations.firstOrNull()?.values?.firstOrNull()?.trim()?.ifEmpty { null },
            title = card.titles.firstOrNull()?.value?.trim()?.ifEmpty { null },
            note = card.notes.firstOrNull()?.value?.trim()?.ifEmpty { null },
            nickname = nicknameList.firstOrNull()?.trim()?.ifEmpty { null },
            birthday = birthdayOf(card.birthday),
        )
    }

    private fun Address.toContactAddress(): ContactAddress = ContactAddress(
        poBox = poBox?.trim()?.ifEmpty { null },
        extended = extendedAddress?.trim()?.ifEmpty { null },
        street = streetAddress?.trim()?.ifEmpty { null },
        locality = locality?.trim()?.ifEmpty { null },
        region = region?.trim()?.ifEmpty { null },
        postalCode = postalCode?.trim()?.ifEmpty { null },
        country = country?.trim()?.ifEmpty { null },
        type = types.firstOrNull()?.value,
    )

    private fun Impp.toContactValue(): ContactValue? {
        val handle = handle?.trim()?.ifEmpty { null }
            ?: uri?.toString()?.trim()?.ifEmpty { null }
            ?: return null
        return ContactValue(handle, protocol ?: types.firstOrNull()?.value)
    }

    private fun birthdayOf(birthday: Birthday?): String? {
        birthday ?: return null
        val text = birthday.text?.trim()?.ifEmpty { null }
        if (text != null) return text
        val partial = birthday.partialDate
        if (partial != null) {
            val year = partial.year
            val month = partial.month
            val day = partial.date
            if (month != null && day != null) {
                val mm = month.toString().padStart(2, '0')
                val dd = day.toString().padStart(2, '0')
                return if (year != null) "$year-$mm-$dd" else "--$mm-$dd"
            }
        }
        // A full local date is stored as a Temporal, not as text.
        return birthday.date?.toString()?.substringBefore('T')
    }

    private const val KEYS_PER_REQUEST = 200

    /** Copies bytes while hashing and counting `BEGIN:VCARD` at line starts. */
    private class VCardCopy(private val digest: MessageDigest) {
        var contacts: Int = 0
            private set
        private var atLineStart = true
        private var matched = 0
        private val needle = "BEGIN:VCARD".toByteArray(Charsets.US_ASCII)
        private var last: Int = '\n'.code

        fun lineFeed(out: java.io.OutputStream) {
            if (last == '\n'.code) return
            out.write('\n'.code)
            digest.update('\n'.code.toByte())
            atLineStart = true
            matched = 0
            last = '\n'.code
        }

        fun copy(input: InputStream, out: java.io.OutputStream) {
            val buf = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buf)
                if (read < 0) break
                digest.update(buf, 0, read)
                out.write(buf, 0, read)
                for (i in 0 until read) track(buf[i].toInt() and 0xff)
            }
        }

        fun finish(out: java.io.OutputStream) = lineFeed(out)

        private fun track(b: Int) {
            if (atLineStart) {
                if (b == needle[matched].toInt()) {
                    matched++
                    if (matched == needle.size) {
                        contacts++
                        matched = 0
                        atLineStart = false
                    }
                } else {
                    matched = if (b == needle[0].toInt()) 1 else 0
                }
            }
            if (b == '\n'.code) {
                atLineStart = true
                matched = 0
            }
            last = b
        }
    }
}
