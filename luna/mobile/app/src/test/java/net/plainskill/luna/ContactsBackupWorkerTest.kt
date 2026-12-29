package net.plainskill.luna

import android.Manifest
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.ContactsContract
import androidx.test.core.app.ApplicationProvider
import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket

/** Contacts fixture with one contact and its provider vCard. */
class ContactsFixtureProvider : ContentProvider() {
    var vcardFile: File? = null

    override fun onCreate() = true

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val columns = projection ?: error("projection required")
        return MatrixCursor(Array(columns.size) { columns[it] }).apply {
            addRow(
                columns.map { column ->
                    when (column) {
                        ContactsContract.Contacts._ID -> 1L
                        ContactsContract.Contacts.LOOKUP_KEY -> "key1"
                        ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP -> 1_000L
                        else -> error("unexpected column $column")
                    }
                }.toTypedArray(),
            )
        }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
        ParcelFileDescriptor.open(vcardFile!!, ParcelFileDescriptor.MODE_READ_ONLY)

    override fun getType(uri: Uri) = "text/vcard"

    override fun insert(uri: Uri, values: ContentValues?): Uri? = error("unused")

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0

    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ContactsBackupWorkerTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    private lateinit var server: ServerSocket
    private val base get() = "http://127.0.0.1:${server.localPort}"

    @Before
    fun setUp() {
        BackupPrefs.storeFactory = { it.getSharedPreferences("test_contacts_worker", Context.MODE_PRIVATE) }
        BackupPrefs.clearSession(context)
        BackupProgress.clear()

        val vcard = File(context.cacheDir, "contacts-fixture.vcf").apply {
            writeText("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n")
        }
        val provider = ContactsFixtureProvider().apply { vcardFile = vcard }
        provider.attachInfo(context, ProviderInfo().apply { authority = ContactsContract.AUTHORITY })
        ShadowContentResolver.registerProviderInternal(ContactsContract.AUTHORITY, provider)
        val vcardUri = Uri.withAppendedPath(
            ContactsContract.Contacts.CONTENT_MULTI_VCARD_URI,
            Uri.encode("key1"),
        )
        shadowOf(context.contentResolver).registerInputStreamSupplier(vcardUri) { vcard.inputStream() }

        server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        Thread {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (_: Exception) { break }
                socket.use { sock ->
                    val reader = sock.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                    var line = reader.readLine()
                    while (!line.isNullOrEmpty()) line = reader.readLine()
                    val body = "{\"status\":\"ok\",\"api\":{\"version\":1,\"oldest_supported\":1}}"
                    val out = body.toByteArray(Charsets.UTF_8)
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                        "Content-Length: ${out.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().apply {
                        write(head.toByteArray(Charsets.ISO_8859_1))
                        write(out)
                        flush()
                    }
                }
            }
        }.apply { isDaemon = true }.start()
    }

    @After
    fun tearDown() {
        server.close()
        BackupPrefs.clearSession(context)
        BackupPrefs.storeFactory = { null }
    }

    private fun signInReady() {
        shadowOf(context as Application).grantPermissions(Manifest.permission.READ_CONTACTS)
        BackupPrefs.saveSession(context, base, "tok", "max")
        BackupPrefs.setTarget(
            context,
            BackupFeature.CONTACTS,
            BackupTarget("d1", "Kitchen", "Phone/Contacts", true),
        )
    }

    private fun run(): ListenableWorker.Result = runBlocking {
        TestListenableWorkerBuilder<ContactsBackupWorker>(context).build().doWork()
    }

    @Test
    fun aStaleSessionResetsTheContactsProgress() {
        signInReady()
        val savedNonce = LunaApi.sessionNonce
        val savedToken = LunaApi.activeToken
        try {
            LunaApi.sessionNonce = { "new-nonce" }
            LunaApi.activeToken = { "new-token" }
            assertEquals(ListenableWorker.Result.failure(), run())
        } finally {
            LunaApi.sessionNonce = savedNonce
            LunaApi.activeToken = savedToken
        }
        assertFalse(BackupProgress.snapshot(BackupFeature.CONTACTS).running)
    }
}
