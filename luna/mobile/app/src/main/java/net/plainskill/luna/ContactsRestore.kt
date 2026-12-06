package net.plainskill.luna

import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.Context
import android.os.Build
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.Email
import android.provider.ContactsContract.CommonDataKinds.Event
import android.provider.ContactsContract.CommonDataKinds.Im
import android.provider.ContactsContract.CommonDataKinds.Nickname
import android.provider.ContactsContract.CommonDataKinds.Note
import android.provider.ContactsContract.CommonDataKinds.Organization
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.CommonDataKinds.Photo
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.CommonDataKinds.StructuredPostal
import android.provider.ContactsContract.CommonDataKinds.Website
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.RawContacts
import android.telephony.PhoneNumberUtils
import java.io.File
import java.security.MessageDigest

/** The account new contacts land in. A null type and name means "This phone only". */
data class ContactAccount(
    val type: String?,
    val name: String?,
    val label: String,
    val detail: String,
    val contacts: Int,
) {
    val isLocal: Boolean get() = type.isNullOrBlank() && name.isNullOrBlank()
}

data class ContactsRestoreRequest(
    val driveId: String,
    val driveLabel: String,
    val folder: String,
    val vcfPath: String,
    val sidecar: ContactsSidecar?,
    val accountType: String?,
    val accountName: String?,
)

data class RestoreResult(
    val added: Int,
    val merged: Int,
    val left: Int,
    val leftNames: List<String>,
    val leftMore: Int,
    val processed: Int,
    val total: Int,
    val writable: Boolean,
    val stopped: Boolean = false,
    val partialError: String? = null,
) {
    val written: Int get() = added + merged
    val partial: Boolean get() = stopped || partialError != null || processed < total
}

/** User-facing failures that happen before anything is written. */
class ContactsCopyException(message: String) : IllegalStateException(message)

/** Thrown inside the streaming parse when the person stopped the restore. */
private class StopSignal : Exception()

/**
 * Restores a downloaded vCard onto this phone: match by phone or email, add
 * what is missing, never overwrite and never delete. The copy is parsed and
 * written in batches so a large address book never sits in memory whole.
 */
class ContactsRestore(
    private val context: Context,
    private val request: ContactsRestoreRequest,
    private val onProgress: (processed: Int, total: Int, added: Int, merged: Int, left: Int) -> Unit,
    private val isStopped: () -> Boolean = { false },
) {
    private val resolver get() = context.contentResolver
    private val countryIso: String? by lazy { phoneCountryIso(context) }

    fun run(): RestoreResult {
        val cache = File.createTempFile("restore-contacts-", ".vcf", context.cacheDir)
        try {
            val baseUrl = BackupPrefs.baseUrl(context)
                ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
            val token = BackupPrefs.token(context)
                ?: throw ContactsCopyException("You are not signed in. Sign in again, then restore.")
            LunaApi.requireCompatible(baseUrl)
            LunaApi.downloadContent(baseUrl, token, request.driveId, request.vcfPath, cache)
            verify(cache)

            val total = request.sidecar?.contacts?.takeIf { it > 0 } ?: ContactsVCard.countInFile(cache)
            if (total <= 0) {
                return RestoreResult(0, 0, 0, emptyList(), 0, 0, 0, writable = false)
            }
            val index = buildIndex(context, countryIso)
            val writable = canSaveBackup(baseUrl, token)
            onProgress(0, total, 0, 0, 0)

            var added = 0
            var merged = 0
            var left = 0
            var processed = 0
            val leftNames = ArrayList<String>()
            var leftMore = 0
            var stopped = false

            val batch = ArrayList<ContactCard>(BATCH)
            var batchPhotoBytes = 0L

            fun flush() {
                if (batch.isEmpty()) return
                val outcome = processBatch(batch, index)
                added += outcome.added
                merged += outcome.merged
                outcome.leftNames.forEach { if (leftNames.size < NAMES_SHOWN) leftNames.add(it) else leftMore++ }
                left += outcome.left
                processed += batch.size
                onProgress(processed, total, added, merged, left)
                batch.clear()
                batchPhotoBytes = 0L
            }

            try {
                ContactsVCard.readCards(cache.inputStream().buffered()) { card ->
                    if (isStopped()) {
                        // A batch is complete on its own: finish the one in hand,
                        // then stop before considering the next card.
                        flush()
                        throw StopSignal()
                    }
                    batch.add(card)
                    batchPhotoBytes += card.photo?.size?.toLong() ?: 0L
                    // Photos make the provider call heavy; keep each batch
                    // under the Binder transaction limit as well as the count.
                    if (batch.size >= BATCH || batchPhotoBytes >= MAX_BATCH_PHOTO_BYTES) flush()
                }
                flush()
            } catch (_: StopSignal) {
                stopped = true
            } catch (e: Exception) {
                if (added + merged + left > 0) {
                    return RestoreResult(
                        added = added,
                        merged = merged,
                        left = left,
                        leftNames = leftNames,
                        leftMore = leftMore,
                        processed = processed,
                        total = total,
                        writable = writable,
                        partialError = LunaApi.describeError(e),
                    )
                }
                throw e
            }

            return RestoreResult(
                added = added,
                merged = merged,
                left = left,
                leftNames = leftNames,
                leftMore = leftMore,
                processed = processed,
                total = total,
                writable = writable,
                stopped = stopped,
            )
        } finally {
            cache.delete()
        }
    }

    private fun verify(file: File) {
        val sidecar = request.sidecar ?: return
        if (file.length() != sidecar.bytes) {
            throw ContactsCopyException(context.getString(R.string.restore_copy_writing))
        }
        val actual = sha256(file)
        if (!actual.equals(sidecar.sha256, ignoreCase = true)) {
            throw ContactsCopyException(context.getString(R.string.restore_copy_damaged))
        }
    }

    private fun canSaveBackup(baseUrl: String, token: String): Boolean {
        val folder = request.folder.trim().trim('/')
        if (folder.isEmpty()) return false
        return try {
            LunaApi.probeWrite(baseUrl, token, request.driveId, folder)
            true
        } catch (_: Exception) {
            false
        }
    }

    private data class BatchOutcome(
        val added: Int,
        val merged: Int,
        val left: Int,
        val leftNames: List<String>,
    )

    private fun processBatch(batch: List<ContactCard>, index: ContactIndex): BatchOutcome {
        if (!BackupConfig.hasContactsAccess(context) || !BackupConfig.hasContactsWriteAccess(context)) {
            throw ContactsCopyException(context.getString(R.string.restore_access_lost))
        }
        // Duplicates inside one batch collapse: the later card's missing values
        // join the earlier one and count as merged, so the counts still add up
        // to the number of cards in the copy.
        val unique = ArrayList<ContactCard>(batch.size)
        var duplicates = 0
        for (card in batch) {
            val existing = unique.indexOfFirst { ContactMatch.sharesKey(it, card, countryIso) }
            if (existing < 0) {
                unique.add(card)
            } else {
                unique[existing] = ContactsRestore.mergeCards(unique[existing], card, countryIso)
                duplicates++
            }
        }

        var added = 0
        var merged = duplicates
        var left = 0
        val leftNames = ArrayList<String>()
        val addOps = ArrayList<ContentProviderOperation>()
        val addIndexes = ArrayList<Int>()
        val addCards = ArrayList<ContactCard>()

        fun noteLeft(card: ContactCard) {
            left++
            leftNames.add(card.displayName.ifBlank { context.getString(R.string.contacts_unnamed) })
        }

        for (card in unique) {
            val matches = if (card.canMatch) index.matches(card, countryIso) else emptySet()
            when {
                matches.isEmpty() -> {
                    val start = addOps.size
                    addOps.add(rawContactInsert())
                    addDataRows(card, start, null, addOps)
                    addIndexes.add(start)
                    addCards.add(card)
                }
                matches.size > 1 -> noteLeft(card)
                else -> {
                    val contactId = matches.first()
                    val additions = ContactMatch.missing(card, contactId, index, countryIso)
                    if (additions == null) {
                        merged++
                    } else {
                        val rawIds = index.raws[contactId].orEmpty()
                        if (rawIds.isEmpty()) {
                            noteLeft(card)
                        } else if (writeMerge(rawIds, additions)) {
                            merged++
                            index.addValues(contactId, additions, countryIso)
                        } else {
                            noteLeft(card)
                        }
                    }
                }
            }
        }

        if (addOps.isNotEmpty()) {
            val results = resolver.applyBatch(ContactsContract.AUTHORITY, addOps)
            for (i in addCards.indices) {
                val rawUri = results[addIndexes[i]].uri ?: continue
                val rawId = ContentUris.parseId(rawUri)
                val contactId = contactIdOf(rawId) ?: continue
                index.add(contactId, rawId, addCards[i], countryIso)
            }
            added += addCards.size
        }
        return BatchOutcome(added, merged, left, leftNames)
    }

    /** Returns true when one of the contact's raw contacts accepted the rows. */
    private fun writeMerge(rawIds: List<Long>, additions: ContactCard): Boolean {
        val ops = ArrayList<ContentProviderOperation>()
        for (rawId in rawIds) {
            ops.clear()
            addDataRows(additions, null, rawId, ops)
            if (ops.isEmpty()) return true
            try {
                resolver.applyBatch(ContactsContract.AUTHORITY, ops)
                return true
            } catch (e: SecurityException) {
                // The person may have taken the permission away mid-run. Stop
                // rather than keep reporting every contact as unchangeable.
                if (!BackupConfig.hasContactsWriteAccess(context)) throw e
            } catch (_: Exception) {
                // This account refuses changes. Try the contact's next raw row.
            }
        }
        return false
    }

    private fun rawContactInsert(): ContentProviderOperation {
        val values = android.content.ContentValues()
        val account = resolvedAccount()
        if (account != null) {
            values.put(RawContacts.ACCOUNT_TYPE, account.first)
            values.put(RawContacts.ACCOUNT_NAME, account.second)
        }
        return ContentProviderOperation.newInsert(RawContacts.CONTENT_URI)
            .withValues(values)
            .build()
    }

    private fun resolvedAccount(): Pair<String, String>? {
        if (!request.accountType.isNullOrBlank()) {
            return request.accountType to request.accountName.orEmpty()
        }
        if (Build.VERSION.SDK_INT >= 34) {
            val type = RawContacts.getLocalAccountType(context)
            val name = RawContacts.getLocalAccountName(context)
            if (!type.isNullOrBlank() && !name.isNullOrBlank()) return type to name
        }
        return null
    }

    /**
     * Appends one Data insert per value. [rawIndex] is the position of the
     * RawContacts insert for a new contact; [rawId] targets a merge.
     */
    private fun addDataRows(
        card: ContactCard,
        rawIndex: Int?,
        rawId: Long?,
        ops: ArrayList<ContentProviderOperation>,
    ) {
        fun data(mimetype: String): ContentProviderOperation.Builder {
            val builder = ContentProviderOperation.newInsert(Data.CONTENT_URI)
                .withValue(Data.MIMETYPE, mimetype)
            if (rawIndex != null) {
                builder.withValueBackReference(Data.RAW_CONTACT_ID, rawIndex)
            } else if (rawId != null) {
                builder.withValue(Data.RAW_CONTACT_ID, rawId)
            }
            return builder
        }

        val hasName = !card.formattedName.isNullOrBlank() || !card.givenName.isNullOrBlank() ||
            !card.familyName.isNullOrBlank() || !card.middleName.isNullOrBlank() ||
            !card.prefix.isNullOrBlank() || !card.suffix.isNullOrBlank()
        if (hasName) {
            ops.add(
                data(StructuredName.CONTENT_ITEM_TYPE).apply {
                    card.formattedName?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.DISPLAY_NAME, it) }
                    card.givenName?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.GIVEN_NAME, it) }
                    card.familyName?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.FAMILY_NAME, it) }
                    card.middleName?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.MIDDLE_NAME, it) }
                    card.prefix?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.PREFIX, it) }
                    card.suffix?.takeIf { it.isNotBlank() }?.let { withValue(StructuredName.SUFFIX, it) }
                }.build(),
            )
        }

        for (phone in card.phones) {
            ops.add(
                data(Phone.CONTENT_ITEM_TYPE)
                    .withValue(Phone.NUMBER, phone.value)
                    .withValue(Phone.TYPE, phoneType(phone.type))
                    .withValue(Phone.LABEL, phone.type?.takeIf { phoneType(it) == Phone.TYPE_CUSTOM }.orEmpty())
                    .build(),
            )
        }
        for (email in card.emails) {
            ops.add(
                data(Email.CONTENT_ITEM_TYPE)
                    .withValue(Email.ADDRESS, email.value)
                    .withValue(Email.TYPE, emailType(email.type))
                    .withValue(Email.LABEL, email.type?.takeIf { emailType(it) == Email.TYPE_CUSTOM }.orEmpty())
                    .build(),
            )
        }
        for (address in card.addresses) {
            val builder = data(StructuredPostal.CONTENT_ITEM_TYPE)
                .withValue(StructuredPostal.TYPE, postalType(address.type))
                .withValue(StructuredPostal.LABEL, address.type?.takeIf { postalType(it) == StructuredPostal.TYPE_CUSTOM }.orEmpty())
            address.poBox?.let { builder.withValue(StructuredPostal.POBOX, it) }
            val street = listOfNotNull(address.street, address.extended)
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .joinToString(", ")
            if (street.isNotEmpty()) builder.withValue(StructuredPostal.STREET, street)
            address.locality?.let { builder.withValue(StructuredPostal.CITY, it) }
            address.region?.let { builder.withValue(StructuredPostal.REGION, it) }
            address.postalCode?.let { builder.withValue(StructuredPostal.POSTCODE, it) }
            address.country?.let { builder.withValue(StructuredPostal.COUNTRY, it) }
            ops.add(builder.build())
        }
        for (site in card.websites) {
            ops.add(
                data(Website.CONTENT_ITEM_TYPE)
                    .withValue(Website.URL, site.value)
                    .withValue(Website.TYPE, websiteType(site.type))
                    .withValue(Website.LABEL, site.type?.takeIf { websiteType(it) == Website.TYPE_CUSTOM }.orEmpty())
                    .build(),
            )
        }
        for (im in card.ims) {
            val protocol = imProtocol(im.type)
            ops.add(
                data(Im.CONTENT_ITEM_TYPE)
                    .withValue(Im.DATA, im.value)
                    .withValue(Im.PROTOCOL, protocol)
                    .withValue(Im.CUSTOM_PROTOCOL, if (protocol == Im.PROTOCOL_CUSTOM) im.type.orEmpty() else "")
                    .build(),
            )
        }
        card.organization?.takeIf { it.isNotBlank() }?.let {
            ops.add(
                data(Organization.CONTENT_ITEM_TYPE)
                    .withValue(Organization.COMPANY, it)
                    .withValue(Organization.TITLE, card.title.orEmpty())
                    .build(),
            )
        }
        card.title?.takeIf { it.isNotBlank() }?.let { title ->
            if (card.organization.isNullOrBlank()) {
                ops.add(data(Organization.CONTENT_ITEM_TYPE).withValue(Organization.TITLE, title).build())
            }
        }
        card.note?.takeIf { it.isNotBlank() }?.let {
            ops.add(data(Note.CONTENT_ITEM_TYPE).withValue(Note.NOTE, it).build())
        }
        card.nickname?.takeIf { it.isNotBlank() }?.let {
            ops.add(data(Nickname.CONTENT_ITEM_TYPE).withValue(Nickname.NAME, it).build())
        }
        card.birthday?.takeIf { it.isNotBlank() }?.let {
            ops.add(
                data(Event.CONTENT_ITEM_TYPE)
                    .withValue(Event.START_DATE, it)
                    .withValue(Event.TYPE, Event.TYPE_BIRTHDAY)
                    .build(),
            )
        }
        card.photo?.takeIf { it.isNotEmpty() }?.let {
            ops.add(data(Photo.CONTENT_ITEM_TYPE).withValue(Photo.PHOTO, it).build())
        }
    }

    private fun contactIdOf(rawId: Long): Long? {
        resolver.query(
            RawContacts.CONTENT_URI,
            arrayOf(RawContacts.CONTACT_ID),
            "${RawContacts._ID} = ?",
            arrayOf(rawId.toString()),
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) return cursor.getLong(0)
        }
        return null
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buf)
                if (read < 0) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val BATCH = 50
        private const val NAMES_SHOWN = 20
        private const val MAX_BATCH_PHOTO_BYTES = 512L * 1024L

        fun phoneCountryIso(context: Context): String? {
            val country = context.resources.configuration.locales[0].country
            return country.takeIf { it.length == 2 && it != "ZZ" }
        }

        /** Every account that already holds contacts, with its contact count. */
        fun accounts(context: Context): List<ContactAccount> {
            val counts = LinkedHashMap<Pair<String?, String?>, MutableSet<Long>>()
            context.contentResolver.query(
                RawContacts.CONTENT_URI,
                arrayOf(RawContacts.CONTACT_ID, RawContacts.ACCOUNT_TYPE, RawContacts.ACCOUNT_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                val contact = cursor.getColumnIndex(RawContacts.CONTACT_ID)
                val type = cursor.getColumnIndex(RawContacts.ACCOUNT_TYPE)
                val name = cursor.getColumnIndex(RawContacts.ACCOUNT_NAME)
                if (contact < 0) return@use
                while (cursor.moveToNext()) {
                    val key = Pair(
                        if (type >= 0 && !cursor.isNull(type)) cursor.getString(type) else null,
                        if (name >= 0 && !cursor.isNull(name)) cursor.getString(name) else null,
                    )
                    counts.getOrPut(key) { HashSet() }.add(cursor.getLong(contact))
                }
            }
            val localType = if (Build.VERSION.SDK_INT >= 34) RawContacts.getLocalAccountType(context) else null
            val localName = if (Build.VERSION.SDK_INT >= 34) RawContacts.getLocalAccountName(context) else null
            val rows = ArrayList<ContactAccount>()
            rows.add(ContactAccount(null, null, "This phone only", "Keeps contacts on this phone.", 0))
            for ((key, ids) in counts) {
                val type = key.first
                val name = key.second
                if (type.isNullOrBlank() && name.isNullOrBlank() ||
                    (type == localType && name == localName)
                ) {
                    rows[0] = rows[0].copy(contacts = rows[0].contacts + ids.size)
                    continue
                }
                rows.add(
                    ContactAccount(
                        type = type,
                        name = name,
                        label = friendlyAccount(type, name),
                        detail = name.orEmpty(),
                        contacts = ids.size,
                    ),
                )
            }
            return rows
        }

        private fun friendlyAccount(type: String?, name: String?): String {
            return when {
                type == null -> "Account"
                type.contains("google", ignoreCase = true) -> "Google"
                type.contains("exchange", ignoreCase = true) -> "Exchange"
                type.contains("outlook", ignoreCase = true) || type.contains("microsoft", ignoreCase = true) -> "Microsoft"
                type.contains("whatsapp", ignoreCase = true) -> "WhatsApp"
                type.contains("telegram", ignoreCase = true) -> "Telegram"
                type.contains("samsung", ignoreCase = true) -> "Samsung"
                else -> type.substringAfterLast('.').replace('_', ' ').replace('-', ' ')
                    .split(' ').joinToString(" ") { word -> word.replaceFirstChar { it.uppercase() } }
                        .ifBlank { name?.substringBefore('@') ?: "Account" }
            }
        }

        fun mergeCards(target: ContactCard, extra: ContactCard, countryIso: String? = null): ContactCard {
            val phones = target.phones.toMutableList()
            for (phone in extra.phones) {
                if (phones.none {
                        ContactMatch.normalizePhone(it.value, countryIso) ==
                            ContactMatch.normalizePhone(phone.value, countryIso)
                    }
                ) {
                    phones.add(phone)
                }
            }
            val emails = target.emails.toMutableList()
            for (email in extra.emails) {
                if (emails.none { ContactMatch.normalizeEmail(it.value) == ContactMatch.normalizeEmail(email.value) }) {
                    emails.add(email)
                }
            }
            val addresses = target.addresses.toMutableList()
            for (address in extra.addresses) {
                if (addresses.none { ContactMatch.normalizeAddress(it) == ContactMatch.normalizeAddress(address) }) {
                    addresses.add(address)
                }
            }
            val websites = target.websites.toMutableList()
            for (site in extra.websites) {
                if (websites.none { ContactMatch.normalizeWebsite(it.value) == ContactMatch.normalizeWebsite(site.value) }) {
                    websites.add(site)
                }
            }
            val ims = target.ims.toMutableList()
            for (im in extra.ims) {
                if (ims.none { ContactMatch.normalizeIm(it) == ContactMatch.normalizeIm(im) }) {
                    ims.add(im)
                }
            }
            return target.copy(
                formattedName = target.formattedName ?: extra.formattedName,
                givenName = target.givenName ?: extra.givenName,
                familyName = target.familyName ?: extra.familyName,
                middleName = target.middleName ?: extra.middleName,
                prefix = target.prefix ?: extra.prefix,
                suffix = target.suffix ?: extra.suffix,
                phones = phones,
                emails = emails,
                addresses = addresses,
                websites = websites,
                ims = ims,
                photo = target.photo ?: extra.photo,
                organization = target.organization ?: extra.organization,
                title = target.title ?: extra.title,
                note = target.note ?: extra.note,
                nickname = target.nickname ?: extra.nickname,
                birthday = target.birthday ?: extra.birthday,
            )
        }
    }
}

/**
 * Pure matching and comparison helpers. Phone numbers are compared as E.164
 * when the phone's country is known, otherwise as digits; emails are trimmed
 * and lowercased. A name is never a match key.
 */
object ContactMatch {
    fun normalizePhone(number: String, countryIso: String?): String {
        val trimmed = number.trim()
        if (trimmed.isEmpty()) return ""
        val digits = trimmed.filter(Char::isDigit)
        if (digits.length < 7) return "short:$digits"
        val e164 = if (!countryIso.isNullOrBlank()) {
            try {
                PhoneNumberUtils.formatNumberToE164(trimmed, countryIso)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        return e164 ?: ("digits:$digits")
    }

    fun normalizeEmail(email: String): String = email.trim().lowercase()

    fun normalizeAddress(address: ContactAddress): String {
        // The phone keeps an apartment or suite at the end of STREET, so the
        // same comparison has to join them the same way.
        val street = listOfNotNull(address.street, address.extended)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString(" ")
        return listOf(
            address.poBox, street, address.locality,
            address.region, address.postalCode, address.country,
        ).joinToString(" ").filter(Char::isLetterOrDigit).lowercase()
    }

    /** A provider's formatted address, stripped the same way as its parts. */
    fun normalizeAddressText(text: String): String =
        text.filter(Char::isLetterOrDigit).lowercase()

    fun normalizeWebsite(value: String): String = value.trim().lowercase()
        .removePrefix("http://")
        .removePrefix("https://")
        .removePrefix("www.")
        .trimEnd('/')

    fun normalizeIm(im: ContactValue): String {
        // The protocol is a display choice; the handle is what a duplicate
        // would repeat. The provider stores the protocol as a number, so
        // compare handles only.
        val handle = im.value.trim().lowercase()
        return handle.substringAfterLast(':')
    }

    fun sharesKey(a: ContactCard, b: ContactCard, countryIso: String?): Boolean {
        val aPhones = a.phones.map { normalizePhone(it.value, countryIso) }.filter { it.isNotEmpty() }.toSet()
        val bPhones = b.phones.map { normalizePhone(it.value, countryIso) }.filter { it.isNotEmpty() }
        if (bPhones.any { it in aPhones }) return true
        val aEmails = a.emails.map { normalizeEmail(it.value) }.filter { it.isNotEmpty() }.toSet()
        return b.emails.any { normalizeEmail(it.value) in aEmails }
    }

    /**
     * The values [card] has that [contactId] does not, or null when it is
     * missing nothing. Single-valued fields and names are never returned.
     */
    fun missing(card: ContactCard, contactId: Long, index: ContactIndex, countryIso: String?): ContactCard? {
        val phones = card.phones.filter { phone ->
            val key = normalizePhone(phone.value, countryIso)
            key.isNotEmpty() && contactId !in index.phones[key].orEmpty()
        }
        val emails = card.emails.filter { email ->
            val key = normalizeEmail(email.value)
            key.isNotEmpty() && contactId !in index.emails[key].orEmpty()
        }
        val known = index.values[contactId].orEmpty()
        val addresses = card.addresses.filter { normalizeAddress(it) !in known }
        val websites = card.websites.filter { normalizeWebsite(it.value) !in known }
        val ims = card.ims.filter { normalizeIm(it) !in known }
        val photo = card.photo?.takeIf { it.isNotEmpty() && contactId !in index.hasPhoto }
        if (phones.isEmpty() && emails.isEmpty() && addresses.isEmpty() && websites.isEmpty() &&
            ims.isEmpty() && photo == null
        ) {
            return null
        }
        return ContactCard(
            phones = phones,
            emails = emails,
            addresses = addresses,
            websites = websites,
            ims = ims,
            photo = photo,
        )
    }
}

/** The phone's contacts, indexed once per restore. */
class ContactIndex(
    val phones: MutableMap<String, MutableSet<Long>> = HashMap(),
    val emails: MutableMap<String, MutableSet<Long>> = HashMap(),
    val values: MutableMap<Long, MutableSet<String>> = HashMap(),
    val raws: MutableMap<Long, MutableList<Long>> = HashMap(),
    val hasPhoto: MutableSet<Long> = HashSet(),
) {
    fun matches(card: ContactCard, countryIso: String?): Set<Long> {
        val out = HashSet<Long>()
        for (phone in card.phones) {
            phones[ContactMatch.normalizePhone(phone.value, countryIso)]?.let { out.addAll(it) }
        }
        for (email in card.emails) {
            emails[ContactMatch.normalizeEmail(email.value)]?.let { out.addAll(it) }
        }
        return out
    }

    fun add(contactId: Long, rawId: Long, card: ContactCard, countryIso: String?) {
        raws.getOrPut(contactId) { ArrayList() }.add(rawId)
        addValues(contactId, card, countryIso)
        if (card.photo != null) hasPhoto.add(contactId)
    }

    fun addValues(contactId: Long, card: ContactCard, countryIso: String?) {
        for (phone in card.phones) {
            val key = ContactMatch.normalizePhone(phone.value, countryIso)
            if (key.isNotEmpty()) phones.getOrPut(key) { HashSet() }.add(contactId)
        }
        for (email in card.emails) {
            val key = ContactMatch.normalizeEmail(email.value)
            if (key.isNotEmpty()) emails.getOrPut(key) { HashSet() }.add(contactId)
        }
        val set = values.getOrPut(contactId) { HashSet() }
        card.addresses.forEach { set.add(ContactMatch.normalizeAddress(it)) }
        card.websites.forEach { set.add(ContactMatch.normalizeWebsite(it.value)) }
        card.ims.forEach { set.add(ContactMatch.normalizeIm(it)) }
        if (card.photo != null) hasPhoto.add(contactId)
    }
}

/** The three bulk queries that teach restore what is already on the phone. */
fun buildIndex(context: Context, countryIso: String?): ContactIndex {
    val index = ContactIndex()
    val resolver = context.contentResolver

    resolver.query(
        ContactsContract.Contacts.CONTENT_URI,
        arrayOf(ContactsContract.Contacts._ID, ContactsContract.Contacts.PHOTO_ID),
        null,
        null,
        null,
    )?.use { cursor ->
        val id = cursor.getColumnIndex(ContactsContract.Contacts._ID)
        val photo = cursor.getColumnIndex(ContactsContract.Contacts.PHOTO_ID)
        while (cursor.moveToNext()) {
            val contactId = cursor.getLong(id)
            if (photo >= 0 && !cursor.isNull(photo) && cursor.getLong(photo) > 0) {
                index.hasPhoto.add(contactId)
            }
        }
    }

    val mimetypes = arrayOf(
        Phone.CONTENT_ITEM_TYPE,
        Email.CONTENT_ITEM_TYPE,
        StructuredPostal.CONTENT_ITEM_TYPE,
        Website.CONTENT_ITEM_TYPE,
        Im.CONTENT_ITEM_TYPE,
    )
    val selection = Data.MIMETYPE + " IN (?,?,?,?,?)"
    resolver.query(
        Data.CONTENT_URI,
        arrayOf(
            Data.CONTACT_ID, Data.RAW_CONTACT_ID, Data.MIMETYPE,
            Data.DATA1, Data.DATA4, Data.DATA5, Data.DATA7, Data.DATA8, Data.DATA9, Data.DATA10,
        ),
        selection,
        mimetypes,
        null,
    )?.use { cursor ->
        val contact = cursor.getColumnIndex(Data.CONTACT_ID)
        val raw = cursor.getColumnIndex(Data.RAW_CONTACT_ID)
        val mimetype = cursor.getColumnIndex(Data.MIMETYPE)
        val data1 = cursor.getColumnIndex(Data.DATA1)
        val data4 = cursor.getColumnIndex(Data.DATA4)
        val data5 = cursor.getColumnIndex(Data.DATA5)
        val data7 = cursor.getColumnIndex(Data.DATA7)
        val data8 = cursor.getColumnIndex(Data.DATA8)
        val data9 = cursor.getColumnIndex(Data.DATA9)
        val data10 = cursor.getColumnIndex(Data.DATA10)
        fun value(index: Int): String? =
            if (index >= 0 && !cursor.isNull(index)) cursor.getString(index) else null
        while (cursor.moveToNext()) {
            val contactId = cursor.getLong(contact)
            val rawId = cursor.getLong(raw)
            if (rawId > 0) {
                index.raws.getOrPut(contactId) { ArrayList() }.add(rawId)
            }
            val first = value(data1)
            when (cursor.getString(mimetype)) {
                Phone.CONTENT_ITEM_TYPE -> {
                    for (number in listOfNotNull(first, value(data4))) {
                        val key = ContactMatch.normalizePhone(number, countryIso)
                        if (key.isNotEmpty()) index.phones.getOrPut(key) { HashSet() }.add(contactId)
                    }
                }
                Email.CONTENT_ITEM_TYPE -> {
                    val key = ContactMatch.normalizeEmail(first.orEmpty())
                    if (key.isNotEmpty()) index.emails.getOrPut(key) { HashSet() }.add(contactId)
                }
                StructuredPostal.CONTENT_ITEM_TYPE -> {
                    val set = index.values.getOrPut(contactId) { HashSet() }
                    val parts = ContactMatch.normalizeAddress(
                        ContactAddress(
                            poBox = value(data5),
                            street = value(data4),
                            locality = value(data7),
                            region = value(data8),
                            postalCode = value(data9),
                            country = value(data10),
                        ),
                    )
                    if (parts.isNotEmpty()) set.add(parts)
                    // Some providers keep only the formatted address.
                    first?.takeIf { it.isNotBlank() }?.let { set.add(ContactMatch.normalizeAddressText(it)) }
                }
                Website.CONTENT_ITEM_TYPE -> {
                    first?.let {
                        index.values.getOrPut(contactId) { HashSet() }.add(ContactMatch.normalizeWebsite(it))
                    }
                }
                Im.CONTENT_ITEM_TYPE -> {
                    first?.let {
                        index.values.getOrPut(contactId) { HashSet() }
                            .add(ContactMatch.normalizeIm(ContactValue(it, value(data5))))
                    }
                }
            }
        }
    }

    resolver.query(
        RawContacts.CONTENT_URI,
        arrayOf(RawContacts._ID, RawContacts.CONTACT_ID),
        null,
        null,
        null,
    )?.use { cursor ->
        val raw = cursor.getColumnIndex(RawContacts._ID)
        val contact = cursor.getColumnIndex(RawContacts.CONTACT_ID)
        while (cursor.moveToNext()) {
            val contactId = cursor.getLong(contact)
            val rawId = cursor.getLong(raw)
            val list = index.raws.getOrPut(contactId) { ArrayList() }
            if (rawId !in list) list.add(rawId)
        }
    }
    return index
}

private fun phoneType(type: String?): Int = when (type?.uppercase()) {
    "CELL", "MOBILE" -> Phone.TYPE_MOBILE
    "WORK" -> Phone.TYPE_WORK
    "HOME" -> Phone.TYPE_HOME
    "FAX" -> Phone.TYPE_FAX_WORK
    "PAGER" -> Phone.TYPE_PAGER
    "MAIN" -> Phone.TYPE_MAIN
    "OTHER" -> Phone.TYPE_OTHER
    null, "" -> Phone.TYPE_OTHER
    else -> Phone.TYPE_CUSTOM
}

private fun emailType(type: String?): Int = when (type?.uppercase()) {
    "HOME" -> Email.TYPE_HOME
    "WORK" -> Email.TYPE_WORK
    "CELL", "MOBILE" -> Email.TYPE_MOBILE
    "INTERNET" -> Email.TYPE_OTHER
    null, "" -> Email.TYPE_OTHER
    else -> Email.TYPE_CUSTOM
}

private fun postalType(type: String?): Int = when (type?.uppercase()) {
    "HOME" -> StructuredPostal.TYPE_HOME
    "WORK" -> StructuredPostal.TYPE_WORK
    "OTHER" -> StructuredPostal.TYPE_OTHER
    null, "" -> StructuredPostal.TYPE_OTHER
    else -> StructuredPostal.TYPE_CUSTOM
}

private fun websiteType(type: String?): Int = when (type?.uppercase()) {
    "HOMEPAGE", "HOME" -> Website.TYPE_HOMEPAGE
    "WORK" -> Website.TYPE_WORK
    "BLOG" -> Website.TYPE_BLOG
    "PROFILE" -> Website.TYPE_PROFILE
    null, "" -> Website.TYPE_OTHER
    else -> Website.TYPE_CUSTOM
}

private fun imProtocol(protocol: String?): Int = when (protocol?.uppercase()) {
    "AIM" -> Im.PROTOCOL_AIM
    "MSN" -> Im.PROTOCOL_MSN
    "YAHOO" -> Im.PROTOCOL_YAHOO
    "SKYPE" -> Im.PROTOCOL_SKYPE
    "QQ" -> Im.PROTOCOL_QQ
    "GOOGLE_TALK", "GTALK" -> Im.PROTOCOL_GOOGLE_TALK
    "ICQ" -> Im.PROTOCOL_ICQ
    "JABBER", "XMPP" -> Im.PROTOCOL_JABBER
    else -> Im.PROTOCOL_CUSTOM
}
