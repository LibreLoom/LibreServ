package net.plainskill.luna

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.transition.Fade
import androidx.transition.TransitionManager
import com.google.android.material.button.MaterialButton
import kotlin.concurrent.thread

/**
 * First-run setup and the two per-feature setups. The steps share screens and
 * copy; what changes is which steps run.
 */
class SetupActivity : AppCompatActivity() {

    enum class Mode { FIRST_RUN, MEDIA_ONLY, CONTACTS_BACKUP, CONTACTS_RESTORE }

    private lateinit var mode: Mode
    private lateinit var root: View
    private lateinit var mediaDriveStep: View
    private lateinit var mediaPermissionStep: View
    private lateinit var contactsForkStep: View
    private lateinit var thisPhoneStep: View

    private lateinit var driveList: RadioGroup
    private lateinit var driveStatus: TextView
    private lateinit var driveContinue: MaterialButton
    private lateinit var grantStatus: TextView
    private lateinit var grantButton: MaterialButton
    private lateinit var contactsCards: LinearLayout
    private lateinit var contactsLooking: TextView
    private lateinit var contactsFoundLine: TextView
    private lateinit var thisPhoneStatus: TextView
    private lateinit var thisPhoneContinue: MaterialButton

    private var currentStep: View? = null
    private var drives: List<LunaApi.Drive> = emptyList()
    private var selectedDrive: LunaApi.Drive? = null
    private var mediaTarget: BackupTarget? = null
    private var contactsTarget: BackupTarget? = null
    private var searchingCopies = false
    private var finishing = false
    private var reasked = false
    private var askedMedia: Array<String> = emptyArray()
    private var asking = Asking.NOTHING
    private var picking = Picking.NOTHING
    private var sharedPending: BackupTarget? = null

    private enum class Asking { NOTHING, MEDIA, NOTIFICATIONS, CONTACTS }
    private enum class Picking { NOTHING, MEDIA, CONTACTS }

    private val pickFolder = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val pick = picking
        picking = Picking.NOTHING
        if (result.resultCode != Activity.RESULT_OK) {
            afterPickerCancelled(pick)
            return@registerForActivityResult
        }
        val data = result.data ?: run {
            afterPickerCancelled(pick)
            return@registerForActivityResult
        }
        val driveId = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_ID)
        val driveLabel = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_LABEL).orEmpty()
        val folder = data.getStringExtra(FolderPickerActivity.RESULT_FOLDER).orEmpty()
        val isPrivate = data.getBooleanExtra(FolderPickerActivity.RESULT_PRIVATE, false)
        if (driveId.isNullOrBlank()) {
            afterPickerCancelled(pick)
            return@registerForActivityResult
        }
        val target = BackupTarget(driveId, driveLabel, folder, isPrivate)
        when (pick) {
            Picking.CONTACTS -> {
                if (!isPrivate) {
                    sharedPending = target
                    confirmSharedFolder()
                } else {
                    completeContactsTarget(target)
                }
            }
            Picking.MEDIA -> {
                mediaTarget = target
                showMediaPermissions()
            }
            Picking.NOTHING -> Unit
        }
    }

    private val requestPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { answers ->
        when (asking) {
            Asking.MEDIA -> afterMedia(answers)
            Asking.NOTIFICATIONS -> {
                asking = Asking.NOTHING
                bindThisPhone()
            }
            Asking.CONTACTS -> {
                asking = Asking.NOTHING
                afterContacts()
            }
            Asking.NOTHING -> Unit
        }
    }

    private val restoreLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) continueAfterContacts()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BackupPrefs.signedIn(this)) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }
        mode = runCatching { Mode.valueOf(intent.getStringExtra(EXTRA_MODE).orEmpty()) }
            .getOrDefault(Mode.FIRST_RUN)
        if (mode == Mode.FIRST_RUN && BackupPrefs.wizardDone(this)) {
            startActivity(ShellActivity.intent(this, ShellActivity.PAGE_MEDIA))
            finish()
            return
        }
        if (mode == Mode.CONTACTS_RESTORE) {
            startActivity(RestoreActivity.intentForFinding(this))
            finish()
            return
        }
        syncSessionOnStart()
        setContentView(R.layout.activity_setup)
        bindViews()
        mediaTarget = BackupPrefs.target(this, BackupFeature.MEDIA)
        contactsTarget = BackupPrefs.target(this, BackupFeature.CONTACTS)
        var savedStep = -1
        savedInstanceState?.let { state ->
            state.getString(STATE_MEDIA)?.let { BackupTarget.fromJson(it) }?.let { mediaTarget = it }
            state.getString(STATE_CONTACTS)?.let { BackupTarget.fromJson(it) }?.let { contactsTarget = it }
            state.getString(STATE_SHARED_PENDING)?.let { BackupTarget.fromJson(it) }?.let { sharedPending = it }
            asking = runCatching { Asking.valueOf(state.getString(STATE_ASKING).orEmpty()) }
                .getOrDefault(Asking.NOTHING)
            picking = runCatching { Picking.valueOf(state.getString(STATE_PICKING).orEmpty()) }
                .getOrDefault(Picking.NOTHING)
            savedStep = state.getInt(STATE_STEP, -1)
        }
        findViewById<View>(R.id.setupSignOut).visibility = if (mode == Mode.FIRST_RUN) View.VISIBLE else View.GONE
        findViewById<View>(R.id.skipMedia).visibility = if (mode == Mode.FIRST_RUN) View.VISIBLE else View.GONE
        findViewById<View>(R.id.skipMediaPerm).visibility = if (mode == Mode.FIRST_RUN) View.VISIBLE else View.GONE

        findViewById<MaterialButton>(R.id.skipMedia).setOnClickListener { link ->
            Haptics.tap(link)
            skipMedia()
        }
        findViewById<MaterialButton>(R.id.skipMediaPerm).setOnClickListener { link ->
            Haptics.tap(link)
            skipMedia()
        }
        findViewById<MaterialButton>(R.id.setupSignOut).setOnClickListener { link ->
            Haptics.tap(link)
            signOut()
        }
        findViewById<View>(R.id.contactsNotNow).setOnClickListener { link ->
            Haptics.tap(link)
            continueAfterContacts()
        }
        thisPhoneContinue.setOnClickListener { button ->
            Haptics.tap(button)
            finishSetup()
        }
        findViewById<View>(R.id.thisPhoneNotNow).setOnClickListener { link ->
            Haptics.tap(link)
            finishSetup()
        }
        findViewById<View>(R.id.setupNotifyAllow).setOnClickListener { button ->
            Haptics.tap(button)
            val missing = BackupConfig.notificationPermissions().filter { !BackupConfig.isGranted(this, it) }
            if (missing.isEmpty()) {
                bindThisPhone()
            } else {
                asking = Asking.NOTIFICATIONS
                requestPermissions.launch(missing.toTypedArray())
            }
        }
        findViewById<View>(R.id.setupBackgroundAllow).setOnClickListener { button ->
            Haptics.tap(button)
            BackgroundAccess.requestUnrestricted(this)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goBack()
        })

        when (savedStep) {
            STEP_MEDIA_DRIVE -> showMediaDrive()
            STEP_MEDIA_PERMISSION -> showMediaPermissions()
            STEP_CONTACTS_FORK -> showContactsFork()
            STEP_THIS_PHONE -> showThisPhone()
            else -> when (mode) {
                // Choosing the folder is the whole step: open the picker and
                // let its result configure contacts, with no confirmation screen.
                Mode.CONTACTS_BACKUP -> if (savedInstanceState == null) openContactsFolderPicker()
                else -> showMediaDrive()
            }
        }
        if (sharedPending != null) confirmSharedFolder()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        mediaTarget?.let { outState.putString(STATE_MEDIA, it.toJson()) }
        contactsTarget?.let { outState.putString(STATE_CONTACTS, it.toJson()) }
        sharedPending?.let { outState.putString(STATE_SHARED_PENDING, it.toJson()) }
        outState.putString(STATE_ASKING, asking.name)
        outState.putString(STATE_PICKING, picking.name)
        outState.putInt(STATE_STEP, when (currentStep) {
            mediaDriveStep -> STEP_MEDIA_DRIVE
            mediaPermissionStep -> STEP_MEDIA_PERMISSION
            contactsForkStep -> STEP_CONTACTS_FORK
            thisPhoneStep -> STEP_THIS_PHONE
            else -> -1
        })
    }

    override fun onResume() {
        super.onResume()
        if (currentStep == thisPhoneStep) bindThisPhone()
    }

    /** App start asks Luna to rotate the credential; the server enforces its spacing. */
    private fun syncSessionOnStart() {
        val app = applicationContext
        thread {
            val nonce = BackupPrefs.sessionNonce(app)
            val rotation = TokenRotator.rotateIfDue(app, force = true)
            if (rotation.outcome == TokenRotator.Outcome.REUSE) {
                BackupPrefs.signOutForReconnect(app, nonce)
                runOnUiThread {
                    if (!isFinishing && !isDestroyed) returnToSignIn()
                }
            }
        }
    }

    private fun returnToSignIn() {
        startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
        finish()
    }

    private fun bindViews() {
        root = findViewById(R.id.setupRoot)
        mediaDriveStep = findViewById(R.id.mediaDriveStep)
        mediaPermissionStep = findViewById(R.id.mediaPermissionStep)
        contactsForkStep = findViewById(R.id.contactsForkStep)
        thisPhoneStep = findViewById(R.id.thisPhoneStep)
        driveList = findViewById(R.id.driveList)
        driveStatus = findViewById(R.id.driveStatus)
        driveContinue = findViewById(R.id.driveContinue)
        grantStatus = findViewById(R.id.grantStatus)
        grantButton = findViewById(R.id.grantButton)
        contactsCards = findViewById(R.id.contactsCards)
        contactsLooking = findViewById(R.id.contactsLooking)
        contactsFoundLine = findViewById(R.id.contactsFoundLine)
        thisPhoneStatus = findViewById(R.id.thisPhoneStatus)
        thisPhoneContinue = findViewById(R.id.thisPhoneContinue)
    }

    private fun showStep(step: View) {
        if (currentStep === step) return
        if (currentStep != null) {
            TransitionManager.beginDelayedTransition(
                root as android.view.ViewGroup,
                Fade().apply { duration = 150 },
            )
        }
        for (view in listOf(mediaDriveStep, mediaPermissionStep, contactsForkStep, thisPhoneStep)) {
            view.visibility = if (view === step) View.VISIBLE else View.GONE
        }
        currentStep = step
    }

    // ----- Media -------------------------------------------------------------

    private fun showMediaDrive() {
        showStep(mediaDriveStep)
        selectedDrive = mediaTarget?.let { target -> drives.firstOrNull { it.id == target.driveId } }
        driveContinue.isEnabled = false
        driveContinue.text = getString(R.string.continue_label)
        driveContinue.setOnClickListener { button ->
            Haptics.tap(button)
            if (drives.isEmpty() || selectedDrive == null) {
                loadDrives()
            } else {
                openMediaFolderPicker(selectedDrive!!)
            }
        }
        showDrives()
        loadDrives()
    }

    private fun loadDrives() {
        val url = BackupPrefs.baseUrl(this)
        val token = BackupPrefs.token(this)
        if (url == null || token == null) {
            driveStatus.setText(R.string.sign_in_again)
            return
        }
        driveStatus.setText(R.string.loading_drives)
        thread {
            try {
                val list = LunaApi.listDrives(url, token)
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    drives = list
                    if (selectedDrive == null) {
                        selectedDrive = list.firstOrNull {
                            it.isUsable && it.id == mediaTarget?.driveId
                        } ?: list.firstOrNull { it.isUsable }
                    }
                    bindDriveRows()
                    if (list.isEmpty()) {
                        driveStatus.setText(R.string.no_drives)
                        driveContinue.text = getString(R.string.check_again)
                        driveContinue.isEnabled = true
                    } else if (list.none { it.isUsable }) {
                        // Every drive is locked, erasing or unplugged: name the
                        // state and the fix, and let them check again.
                        val locked = list.firstOrNull { it.state == LunaApi.DriveState.LOCKED }
                        driveStatus.text = (locked ?: list.first()).unavailableHelp
                            ?: getString(R.string.no_drives)
                        driveContinue.text = getString(R.string.check_again)
                        driveContinue.isEnabled = true
                    } else {
                        driveStatus.setText(R.string.tap_a_drive)
                        driveContinue.text = getString(R.string.continue_label)
                        driveContinue.isEnabled = selectedDrive != null
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    driveStatus.text = LunaApi.describeError(e)
                    driveContinue.text = getString(R.string.check_again)
                    driveContinue.isEnabled = true
                }
            }
        }
    }

    private fun showDrives() {
        driveList.removeAllViews()
    }

    private fun bindDriveRows() {
        driveList.setOnCheckedChangeListener(null)
        driveList.removeAllViews()
        drives.forEach { drive ->
            val row = layoutInflater.inflate(R.layout.item_choice_row, driveList, false) as RadioButton
            row.id = View.generateViewId()
            row.text = drive.displayName
            row.tag = drive.id
            row.isEnabled = drive.isUsable
            row.isChecked = selectedDrive?.id == drive.id && drive.isUsable
            driveList.addView(row)
        }
        driveList.setOnCheckedChangeListener { group, checkedId ->
            val row = group.findViewById<RadioButton>(checkedId) ?: return@setOnCheckedChangeListener
            Haptics.select(driveList)
            selectedDrive = drives.firstOrNull { it.id == row.tag }
            driveContinue.isEnabled = selectedDrive != null
        }
        driveContinue.isEnabled = selectedDrive != null
    }

    private fun openMediaFolderPicker(drive: LunaApi.Drive) {
        val start = if (mediaTarget?.driveId == drive.id) mediaTarget?.folder.orEmpty() else ""
        picking = Picking.MEDIA
        pickFolder.launch(
            FolderPickerActivity.intent(
                this,
                pickDrive = false,
                driveId = drive.id,
                driveLabel = drive.label,
                startPath = start,
            ),
        )
    }

    private fun showMediaPermissions() {
        // Only what this phone does not allow yet is listed, and only that is
        // asked for. With everything already allowed the screen is skipped.
        val missing = BackupConfig.mediaPermissionsToAsk(this)
        if (missing.isEmpty()) {
            saveMediaAndContinue()
            return
        }
        showStep(mediaPermissionStep)
        grantStatus.text = ""
        grantButton.isEnabled = true
        bindPhotoRow()
        val photosMissing = !BackupConfig.hasFullPhotoAccess(this)
        val locationMissing = BackupConfig.isMissingMediaLocation(this)
        grantButton.setText(
            if (photosMissing) R.string.perm_continue else R.string.perm_location_allow,
        )
        findViewById<View>(R.id.permPhotosRow).visibility =
            if (photosMissing) View.VISIBLE else View.GONE
        findViewById<View>(R.id.permLocationDivider).visibility =
            if (photosMissing && locationMissing) View.VISIBLE else View.GONE
        findViewById<View>(R.id.permLocationRow).visibility =
            if (locationMissing) View.VISIBLE else View.GONE
        grantButton.setOnClickListener { button ->
            Haptics.tap(button)
            startGrant()
        }
    }

    private fun bindPhotoRow() {
        findViewById<TextView>(R.id.permPhotosBody).setText(
            if (BackupConfig.hasSelectedPhotosOnly(this)) R.string.photos_selected_body
            else R.string.perm_photos_body,
        )
    }

    private fun skipMedia() {
        // Skipping saves nothing; a folder picked on the way is discarded too.
        if (!BackupPrefs.configured(this, BackupFeature.MEDIA)) mediaTarget = null
        when (mode) {
            Mode.FIRST_RUN -> showContactsFork()
            Mode.MEDIA_ONLY -> {
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
            else -> Unit
        }
    }

    private fun startGrant() {
        val missing = BackupConfig.mediaPermissionsToAsk(this)
        if (missing.isEmpty()) {
            saveMediaAndContinue()
            return
        }
        grantButton.isEnabled = false
        grantStatus.setText(R.string.asking_permissions)
        reasked = false
        asking = Asking.MEDIA
        askedMedia = missing
        requestPermissions.launch(missing)
    }

    private fun afterMedia(answers: Map<String, Boolean>) {
        val unanswered = unanswered(askedMedia, answers)
        if (unanswered.isNotEmpty() && !reasked) {
            reasked = true
            asking = Asking.MEDIA
            requestPermissions.launch(unanswered)
            return
        }
        reasked = false
        asking = Asking.NOTHING
        bindPhotoRow()
        if (!BackupConfig.hasPhotoAccess(this)) {
            grantStatus.text = BackupConfig.photosDeniedMessage()
            grantButton.isEnabled = true
            return
        }
        saveMediaAndContinue()
    }

    /** Keeps the folder picked on the way here and moves on to the next step. */
    private fun saveMediaAndContinue() {
        mediaTarget?.let { BackupPrefs.setTarget(this, BackupFeature.MEDIA, it, enabled = true) }
        when (mode) {
            Mode.FIRST_RUN -> showContactsFork()
            Mode.MEDIA_ONLY -> finishFeatureSetup()
            else -> Unit
        }
    }

    private fun unanswered(asked: Array<String>, answers: Map<String, Boolean>): Array<String> =
        asked.filter { answers[it] == null && !BackupConfig.isGranted(this, it) }.toTypedArray()

    // ----- Contacts ----------------------------------------------------------

    /**
     * Contacts setup is only a destination choice: the folder picker validates
     * the folder and creates one only when the person asks for it. The result
     * saves the target and returns to the page that sent us here.
     */
    private fun openContactsFolderPicker() {
        val saved = contactsTarget ?: BackupPrefs.target(this, BackupFeature.CONTACTS)
        picking = Picking.CONTACTS
        pickFolder.launch(
            FolderPickerActivity.intent(
                this,
                pickDrive = true,
                driveId = saved?.driveId?.ifBlank { null },
                driveLabel = saved?.driveLabel?.ifBlank { null },
                startPath = saved?.folder.orEmpty(),
                title = getString(R.string.setup_where_to_save),
            ),
        )
    }

    private fun afterPickerCancelled(pick: Picking) {
        if (pick != Picking.CONTACTS) return
        if (mode == Mode.FIRST_RUN) showContactsFork() else finish()
    }

    private fun confirmSharedFolder() {
        AlertDialog.Builder(this)
            .setMessage(R.string.setup_shared_folder_warning)
            .setNegativeButton(R.string.setup_choose_another) { _, _ ->
                sharedPending = null
                openContactsFolderPicker()
            }
            .setPositiveButton(R.string.use_this_folder) { _, _ ->
                val target = sharedPending ?: return@setPositiveButton
                sharedPending = null
                completeContactsTarget(target)
            }
            .show()
    }

    private fun completeContactsTarget(target: BackupTarget) {
        contactsTarget = target
        BackupPrefs.setTarget(this, BackupFeature.CONTACTS, target, enabled = true)
        // Scheduling waits for finishSetup / finishFeatureSetup so choosing a
        // contacts folder mid-wizard never starts a backup on its own.
        if (BackupConfig.hasContactsAccess(this)) {
            afterContacts()
        } else {
            asking = Asking.CONTACTS
            requestPermissions.launch(BackupConfig.contactsPermissions())
        }
    }

    private fun afterContacts() {
        when (mode) {
            Mode.FIRST_RUN -> continueAfterContacts()
            Mode.CONTACTS_BACKUP -> finishFeatureSetup()
            else -> continueAfterContacts()
        }
    }

    /** "This phone" is optional; with neither feature on, go straight to Done. */
    private fun continueAfterContacts() {
        if (mode != Mode.FIRST_RUN) {
            finishFeatureSetup()
            return
        }
        val anyConfigured = BackupFeature.values().any { BackupPrefs.configured(this, it) }
        if (anyConfigured) showThisPhone() else finishSetup()
    }

    private fun showContactsFork() {
        showStep(contactsForkStep)
        contactsLooking.visibility = View.VISIBLE
        contactsFoundLine.visibility = View.GONE
        contactsCards.visibility = View.GONE
        contactsCards.removeAllViews()
        if (searchingCopies) return
        searchingCopies = true
        val ctx = applicationContext
        thread {
            // A guided moment may look once; a short timeout falls back to
            // backup-first, and a failed search is not an error here.
            val found = runCatching {
                LunaApi.withDeadline(4_000L) { ContactsFinder.find(ctx) }
            }.getOrDefault(emptyList())
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                searchingCopies = false
                if (!BackupPrefs.signedIn(this)) {
                    BackupPrefs.signOutForReconnect(applicationContext)
                    returnToSignIn()
                    return@runOnUiThread
                }
                bindContactsFork(found)
            }
        }
    }

    private fun bindContactsFork(found: List<ContactsCopy>) {
        contactsLooking.visibility = View.GONE
        contactsCards.removeAllViews()
        contactsCards.visibility = View.VISIBLE
        if (found.isEmpty()) {
            contactsFoundLine.visibility = View.GONE
            addChoiceCard(
                getString(R.string.setup_backup_contacts),
                getString(R.string.setup_backup_contacts_body),
            ) { openContactsFolderPicker() }
            addChoiceCard(
                getString(R.string.setup_restore_contacts),
                getString(R.string.setup_restore_contacts_body),
            ) { restoreLauncher.launch(RestoreActivity.intentForFinding(this)) }
            return
        }

        val newest = found.first()
        contactsFoundLine.text = getString(R.string.setup_contacts_found, newest.device)
        contactsFoundLine.visibility = View.VISIBLE
        addChoiceCard(
            getString(R.string.setup_restore_contacts),
            "${newest.device} - ${Formats.copyDate(newest.whenAt)}\n" +
                Formats.copyLine(newest.contacts, newest.bytes),
        ) {
            val intent = if (found.size == 1) {
                RestoreActivity.intentForCopy(this, newest)
            } else {
                RestoreActivity.intentForFinding(this, found)
            }
            restoreLauncher.launch(intent)
        }
        addChoiceCard(
            getString(R.string.setup_backup_this_phone),
            getString(R.string.setup_backup_this_phone_body),
        ) { openContactsFolderPicker() }
    }

    private fun addChoiceCard(title: String, body: String, onClick: () -> Unit) {
        val card = layoutInflater.inflate(R.layout.view_choice_card, contactsCards, false)
        card.findViewById<TextView>(R.id.choiceTitle).text = title
        card.findViewById<TextView>(R.id.choiceBody).text = body
        card.contentDescription = "$title. $body"
        card.setOnClickListener {
            Haptics.select(card)
            onClick()
        }
        contactsCards.addView(card)
    }

    // ----- This phone --------------------------------------------------------

    private fun showThisPhone() {
        showStep(thisPhoneStep)
        thisPhoneStatus.text = ""
        thisPhoneContinue.isEnabled = true
        bindThisPhone()
    }

    private fun bindThisPhone() {
        val notificationsAllowed = BackupConfig.notificationPermissions().isEmpty() ||
            ContextCompat.checkSelfPermission(
                this,
                BackupConfig.notificationPermissions().first(),
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        findViewById<TextView>(R.id.setupNotifyValue).setText(
            if (notificationsAllowed) R.string.settings_allowed else R.string.settings_not_allowed,
        )
        findViewById<View>(R.id.setupNotifyAllow).visibility =
            if (notificationsAllowed) View.GONE else View.VISIBLE
        val backgroundAllowed = BackgroundAccess.isUnrestricted(this)
        findViewById<TextView>(R.id.setupBackgroundValue).setText(
            if (backgroundAllowed) R.string.settings_allowed else R.string.settings_not_allowed,
        )
        findViewById<View>(R.id.setupBackgroundAllow).visibility =
            if (backgroundAllowed) View.GONE else View.VISIBLE
    }

    private fun finishSetup() {
        if (finishing) return
        finishing = true
        thisPhoneContinue.isEnabled = false
        thisPhoneStatus.setText(R.string.checking_folder)
        val features = BackupFeature.values().filter { BackupPrefs.configured(this, it) }
        val ctx = applicationContext
        thread {
            var failure: String? = null
            for (feature in features) {
                val result = BackupConfig.testSaved(ctx, feature)
                if (!result.ok) {
                    failure = result.message
                    break
                }
            }
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                finishing = false
                thisPhoneContinue.isEnabled = true
                if (!BackupPrefs.signedIn(this)) {
                    BackupPrefs.signOutForReconnect(applicationContext)
                    returnToSignIn()
                    return@runOnUiThread
                }
                if (failure != null) {
                    thisPhoneStatus.text = failure
                    return@runOnUiThread
                }
                if (mode == Mode.FIRST_RUN) {
                    BackupPrefs.setWizardDone(this, true)
                    if (BackupPrefs.configured(this, BackupFeature.MEDIA) && BackupConfig.hasPhotoAccess(this)) {
                        BackupPrefs.setAskedMediaExtras(this, true)
                    }
                    WorkScheduler.schedule(this)
                    val page = if (BackupPrefs.configured(this, BackupFeature.CONTACTS)) {
                        ShellActivity.PAGE_CONTACTS
                    } else {
                        ShellActivity.PAGE_MEDIA
                    }
                    startActivity(ShellActivity.intent(this, page))
                    finish()
                } else {
                    WorkScheduler.schedule(this)
                    setResult(Activity.RESULT_OK)
                    finish()
                }
            }
        }
    }

    private fun finishFeatureSetup() {
        WorkScheduler.schedule(this)
        setResult(Activity.RESULT_OK)
        finish()
    }

    // ----- Back and sign out -------------------------------------------------

    private fun goBack() {
        when (currentStep) {
            mediaPermissionStep -> showMediaDrive()
            contactsForkStep -> {
                if (mode == Mode.FIRST_RUN) showMediaDrive() else finish()
            }
            thisPhoneStep -> {
                if (mode == Mode.FIRST_RUN) showContactsFork() else finish()
            }
            else -> finish()
        }
    }

    private fun signOut() {
        WorkScheduler.cancel(this)
        ContactsRestoreProgress.clear()
        BackupPrefs.clearSession(this)
        returnToSignIn()
    }

    companion object {
        const val EXTRA_MODE = "mode"

        private const val STATE_MEDIA = "state_media"
        private const val STATE_CONTACTS = "state_contacts"
        private const val STATE_SHARED_PENDING = "state_shared_pending"
        private const val STATE_ASKING = "state_asking"
        private const val STATE_PICKING = "state_picking"
        private const val STATE_STEP = "state_step"
        private const val STEP_MEDIA_DRIVE = 0
        private const val STEP_MEDIA_PERMISSION = 1
        private const val STEP_CONTACTS_FORK = 2
        private const val STEP_THIS_PHONE = 3

        fun intent(activity: Activity, mode: Mode): Intent =
            Intent(activity, SetupActivity::class.java).putExtra(EXTRA_MODE, mode.name)
    }
}
