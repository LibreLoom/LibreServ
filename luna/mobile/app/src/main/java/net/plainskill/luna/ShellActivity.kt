package net.plainskill.luna

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.GravityCompat
import androidx.drawerlayout.widget.DrawerLayout
import androidx.fragment.app.Fragment
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.button.MaterialButton
import kotlin.concurrent.thread

class ShellActivity : AppCompatActivity() {

    private lateinit var drawer: DrawerLayout
    private lateinit var toolbar: MaterialToolbar
    private lateinit var navMedia: TextView
    private lateinit var navContacts: TextView
    private lateinit var navSettings: TextView
    private lateinit var accountLabel: TextView

    private val requestMedia = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

    private var currentPage = PAGE_MEDIA

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BackupPrefs.signedIn(this)) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }
        if (!BackupPrefs.wizardDone(this)) {
            startActivity(SetupActivity.intent(this, SetupActivity.Mode.FIRST_RUN))
            finish()
            return
        }
        setContentView(R.layout.activity_shell)
        BackupNotifications.ensureChannels(this)

        drawer = findViewById(R.id.drawer)
        toolbar = findViewById(R.id.toolbar)
        navMedia = findViewById(R.id.navMedia)
        navContacts = findViewById(R.id.navContacts)
        navSettings = findViewById(R.id.navSettings)
        accountLabel = findViewById(R.id.accountLabel)

        toolbar.setNavigationOnClickListener { drawer.openDrawer(GravityCompat.START) }
        accountLabel.text = BackupPrefs.displayName(this) ?: ""
        syncSessionOnStart()

        navMedia.setOnClickListener { requestPage(PAGE_MEDIA) }
        navContacts.setOnClickListener { requestPage(PAGE_CONTACTS) }
        navSettings.setOnClickListener { requestPage(PAGE_SETTINGS) }
        findViewById<MaterialButton>(R.id.signOutButton).setOnClickListener { signOut() }

        val requested = intent.getStringExtra(EXTRA_PAGE)
        currentPage = savedInstanceState?.getString(STATE_PAGE)?.takeIf { it in PAGES }
            ?: requested?.takeIf { it in PAGES }
            ?: PAGE_MEDIA
        if (savedInstanceState == null) {
            showPage(currentPage)
        }
        highlight(currentPage)
        toolbar.title = titleFor(currentPage)
        WorkScheduler.schedule(this)
    }

    /**
     * App start asks Luna to rotate the credential (the server enforces the
     * one-hour spacing), then catches up a display name saved before this app
     * stored one. A token Luna calls revoked sends the app back to sign-in.
     */
    private fun syncSessionOnStart() {
        val ctx = applicationContext
        thread {
            val nonce = BackupPrefs.sessionNonce(ctx)
            val rotation = TokenRotator.rotateIfDue(ctx, force = true)
            if (rotation.outcome == TokenRotator.Outcome.REUSE) {
                BackupPrefs.signOutForReconnect(ctx, nonce)
                runOnUiThread {
                    if (!isFinishing && !isDestroyed) returnToLogin()
                }
                return@thread
            }
            if (rotation.outcome == TokenRotator.Outcome.NOT_SIGNED_IN ||
                BackupPrefs.sessionNonce(ctx) != nonce
            ) {
                return@thread
            }
            val url = BackupPrefs.baseUrl(ctx) ?: return@thread
            val token = BackupPrefs.token(ctx) ?: return@thread
            try {
                val name = LunaApi.authMe(url, token).displayName
                BackupPrefs.setDisplayName(ctx, name)
                runOnUiThread {
                    if (!isFinishing && !isDestroyed) accountLabel.text = name
                }
            } catch (e: LunaApi.ApiException) {
                if (e.unauthorized && !e.stale) {
                    BackupPrefs.signOutForReconnect(ctx, nonce)
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) returnToLogin()
                    }
                }
            } catch (_: Exception) {
                // Keep the saved name while Luna is offline.
            }
        }
    }

    private fun returnToLogin() {
        WorkScheduler.cancel(this)
        ContactsRestoreProgress.clear()
        startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
        finish()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STATE_PAGE, currentPage)
    }

    override fun onResume() {
        super.onResume()
        if (!BackupPrefs.signedIn(this)) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }
        if (!BackupPrefs.wizardDone(this)) {
            startActivity(SetupActivity.intent(this, SetupActivity.Mode.FIRST_RUN))
            finish()
            return
        }
        askForMissingMedia()
    }

    /**
     * People who set up before videos and photo locations were backed up never
     * saw those prompts. Ask once, with a reason first. Contacts-only setups
     * are left alone.
     */
    private fun askForMissingMedia() {
        if (!BackupPrefs.configured(this, BackupFeature.MEDIA)) return
        if (BackupPrefs.askedMediaExtras(this)) return
        val missing = BackupConfig.missingMediaPermissions(this)
        // Without photo access the worker already tells the person what to do.
        if (missing.isEmpty() || !BackupConfig.hasPhotoAccess(this)) return
        BackupPrefs.setAskedMediaExtras(this, true)
        AlertDialog.Builder(this)
            .setTitle(R.string.location_prompt_title)
            .setMessage(R.string.location_prompt_body)
            .setPositiveButton(R.string.location_prompt_ok) { _, _ -> requestMedia.launch(missing.toTypedArray()) }
            .setNegativeButton(R.string.location_prompt_later, null)
            .show()
    }

    /** Used by the quiet background notice on either backup page. */
    fun openSettings() {
        requestPage(PAGE_SETTINGS)
    }

    private fun requestPage(page: String) {
        // Switch right away so the tap feels responsive. Closing the drawer
        // afterwards still animates it shut over the new page.
        if (page != currentPage) {
            currentPage = page
            showPage(page)
            highlight(page)
            toolbar.title = titleFor(page)
        }
        if (drawer.isDrawerOpen(GravityCompat.START)) {
            drawer.closeDrawer(GravityCompat.START)
        }
    }

    private fun showPage(page: String) {
        val fm = supportFragmentManager
        val tx = fm.beginTransaction()
        for (tag in PAGES) {
            val existing = fm.findFragmentByTag(tag)
            if (tag == page) {
                if (existing == null) {
                    tx.add(R.id.content, createPage(tag), tag)
                } else {
                    tx.show(existing)
                }
            } else if (existing != null) {
                tx.hide(existing)
            }
        }
        tx.commit()
    }

    private fun createPage(page: String): Fragment = when (page) {
        PAGE_CONTACTS -> ContactsFragment()
        PAGE_SETTINGS -> SettingsFragment()
        else -> MediaFragment()
    }

    private fun titleFor(page: String): String = when (page) {
        PAGE_CONTACTS -> getString(R.string.nav_contacts_backup)
        PAGE_SETTINGS -> getString(R.string.nav_settings)
        else -> getString(R.string.nav_media_backup)
    }

    private fun highlight(page: String) {
        val items = listOf(
            PAGE_MEDIA to navMedia,
            PAGE_CONTACTS to navContacts,
            PAGE_SETTINGS to navSettings,
        )
        for ((id, view) in items) {
            view.isSelected = id == page
        }
    }

    private fun signOut() {
        WorkScheduler.cancel(this)
        ContactsRestoreProgress.clear()
        BackupPrefs.clearSession(this)
        returnToLogin()
    }

    companion object {
        const val PAGE_MEDIA = "media"
        const val PAGE_CONTACTS = "contacts"
        const val PAGE_SETTINGS = "settings"
        const val EXTRA_PAGE = "page"
        private const val STATE_PAGE = "page"
        private val PAGES = listOf(PAGE_MEDIA, PAGE_CONTACTS, PAGE_SETTINGS)

        /** Opens the shell on a page; used after setup to land on what was just configured. */
        fun intent(context: Context, page: String): Intent =
            Intent(context, ShellActivity::class.java).putExtra(EXTRA_PAGE, page)
    }
}
