package net.plainskill.luna

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.button.MaterialButton
import kotlin.concurrent.thread

class SetupActivity : AppCompatActivity() {

    private lateinit var driveStep: View
    private lateinit var permissionStep: View
    private lateinit var driveList: RadioGroup
    private lateinit var driveStatus: TextView
    private lateinit var driveContinue: MaterialButton
    private lateinit var grantStatus: TextView
    private lateinit var grantButton: MaterialButton

    private var drives: List<LunaApi.Drive> = emptyList()
    private var selected: LunaApi.Drive? = null
    private var waitingForBattery = false
    private var finishingSetup = false
    private var reasked = false
    private var asking = Asking.NOTHING

    /** Which permission prompt is on screen, so its answer goes to the right step. */
    private enum class Asking { NOTHING, MEDIA, NOTIFICATIONS }

    private val pickFolder = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@registerForActivityResult
        val data = result.data ?: return@registerForActivityResult
        val driveId = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_ID) ?: return@registerForActivityResult
        val driveLabel = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_LABEL).orEmpty()
        val folder = data.getStringExtra(FolderPickerActivity.RESULT_FOLDER).orEmpty()
        BackupPrefs.setDrive(this, driveId, driveLabel)
        BackupPrefs.setFolderPrefix(this, folder)
        showPermissions()
    }

    // Photos and videos first (they are required), then notifications, then background use.
    // One launcher serves both prompts: a prompt that asked only some of its
    // permissions is asked again from its own answer, and a registered launcher
    // cannot launch itself from its initializer.
    private val requestPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { answers ->
        when (asking) {
            Asking.MEDIA -> afterMedia(answers)
            Asking.NOTIFICATIONS -> afterNotifications(answers)
            Asking.NOTHING -> Unit
        }
    }

    private val batteryPrompt = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        waitingForBattery = false
        finishSetup()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BackupPrefs.signedIn(this)) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }
        if (BackupPrefs.setupComplete(this)) {
            startActivity(Intent(this, ShellActivity::class.java))
            finish()
            return
        }
        setContentView(R.layout.activity_setup)
        driveStep = findViewById(R.id.driveStep)
        permissionStep = findViewById(R.id.permissionStep)
        driveList = findViewById(R.id.driveList)
        driveStatus = findViewById(R.id.driveStatus)
        driveContinue = findViewById(R.id.driveContinue)
        grantStatus = findViewById(R.id.grantStatus)
        grantButton = findViewById(R.id.grantButton)

        driveContinue.isEnabled = false
        driveContinue.setOnClickListener {
            if (drives.isEmpty()) {
                loadDrives()
            } else {
                openFolderPicker()
            }
        }
        grantButton.setOnClickListener { startGrant() }
        findViewById<TextView>(R.id.setupSignOut).setOnClickListener { signOut() }
        findViewById<TextView>(R.id.permSignOut).setOnClickListener { signOut() }

        showDrives()
        loadDrives()
    }

    override fun onResume() {
        super.onResume()
        // Some phones never return a result for the battery screen, so coming
        // back counts as an answer. waitingForBattery is armed only once that
        // screen is up (see askBatteryThenFinish).
        if (waitingForBattery) {
            waitingForBattery = false
            finishSetup()
        }
    }

    private fun showDrives() {
        driveStep.visibility = View.VISIBLE
        permissionStep.visibility = View.GONE
    }

    private fun showPermissions() {
        driveStep.visibility = View.GONE
        permissionStep.visibility = View.VISIBLE
        grantStatus.text = ""
        bindPhotoRow()
        // Android 9 and older has no location or notification prompt to explain.
        val hasLocation = Build.VERSION.SDK_INT >= 29
        val hasNotifications = BackupConfig.notificationPermissions().isNotEmpty()
        findViewById<View>(R.id.permLocationRow).visibility = if (hasLocation) View.VISIBLE else View.GONE
        findViewById<View>(R.id.permLocationDivider).visibility = if (hasLocation) View.VISIBLE else View.GONE
        findViewById<View>(R.id.permNotifyRow).visibility = if (hasNotifications) View.VISIBLE else View.GONE
        findViewById<View>(R.id.permNotifyDivider).visibility = if (hasNotifications) View.VISIBLE else View.GONE
    }

    /** Says so when Android handed over only the photos and videos someone picked. */
    private fun bindPhotoRow() {
        findViewById<TextView>(R.id.permPhotosBody).setText(
            if (BackupConfig.hasSelectedPhotosOnly(this)) R.string.photos_selected_body
            else R.string.perm_photos_body
        )
    }

    private fun loadDrives() {
        val url = BackupPrefs.baseUrl(this)
        val token = BackupPrefs.token(this)
        if (url == null || token == null) {
            driveStatus.text = getString(R.string.sign_in_again)
            return
        }
        driveStatus.text = getString(R.string.loading_drives)
        thread {
            try {
                val list = LunaApi.listDrives(url, token)
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    drives = list
                    bindDriveRows()
                    if (list.isEmpty()) {
                        driveStatus.text = getString(R.string.no_drives)
                        driveContinue.text = getString(R.string.check_again)
                        driveContinue.isEnabled = true
                    } else {
                        driveStatus.text = getString(R.string.tap_a_drive)
                        driveContinue.text = getString(R.string.continue_label)
                        driveContinue.isEnabled = selected != null
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    driveStatus.text = LunaApi.describeError(e)
                    driveContinue.text = getString(R.string.check_again)
                    driveContinue.isEnabled = true
                }
            }
        }
    }

    private fun bindDriveRows() {
        driveList.setOnCheckedChangeListener(null)
        driveList.removeAllViews()
        drives.forEach { drive ->
            val row = layoutInflater.inflate(R.layout.item_choice_row, driveList, false) as RadioButton
            row.id = View.generateViewId()
            row.text = drive.displayName
            row.tag = drive.id
            // A locked, unplugged or read-only drive can't hold the backup.
            row.isEnabled = drive.unavailable == null
            row.isChecked = selected?.id == drive.id && drive.unavailable == null
            driveList.addView(row)
        }
        if (drives.isEmpty()) {
            driveContinue.text = getString(R.string.check_again)
            driveContinue.isEnabled = true
        } else {
            driveContinue.text = getString(R.string.continue_label)
            driveContinue.isEnabled = selected != null
        }
        driveList.setOnCheckedChangeListener { group, checkedId ->
            val row = group.findViewById<RadioButton>(checkedId) ?: return@setOnCheckedChangeListener
            selected = drives.firstOrNull { it.id == row.tag }
            driveContinue.isEnabled = selected != null
        }
    }

    private fun openFolderPicker() {
        val drive = selected
        if (drive == null) {
            driveStatus.text = getString(R.string.pick_a_drive_first)
            return
        }
        BackupPrefs.setDrive(this, drive.id, drive.label)
        pickFolder.launch(
            FolderPickerActivity.intent(
                this,
                pickDrive = false,
                driveId = drive.id,
                driveLabel = drive.label,
                startPath = "",
            )
        )
    }

    private fun startGrant() {
        grantButton.isEnabled = false
        grantStatus.text = getString(R.string.asking_permissions)
        finishingSetup = false
        waitingForBattery = false
        reasked = false
        askMedia(BackupConfig.mediaPermissions())
    }

    private fun askMedia(permissions: Array<String>) {
        asking = Asking.MEDIA
        requestPermissions.launch(permissions)
    }

    /**
     * Setup moves on only once every permission has an answer. Photos, videos
     * and their locations arrive as one prompt, but a phone that leaves one of
     * them out of the answer never asked it: ask once more.
     */
    private fun afterMedia(answers: Map<String, Boolean>) {
        val unanswered = unanswered(BackupConfig.mediaPermissions(), answers)
        if (unanswered.isNotEmpty() && !reasked) {
            reasked = true
            askMedia(unanswered)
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
        askNotificationsThenBattery()
    }

    private fun afterNotifications(answers: Map<String, Boolean>) {
        val unanswered = unanswered(BackupConfig.notificationPermissions(), answers)
        if (unanswered.isNotEmpty() && !reasked) {
            reasked = true
            askNotifications(unanswered)
            return
        }
        reasked = false
        asking = Asking.NOTHING
        askBatteryThenFinish()
    }

    /** Permissions the phone never put in front of the person, so they gave no answer. */
    private fun unanswered(asked: Array<String>, answers: Map<String, Boolean>): Array<String> =
        asked.filter { answers[it] == null && !BackupConfig.isGranted(this, it) }.toTypedArray()

    private fun askNotificationsThenBattery() {
        val missing = BackupConfig.notificationPermissions().filter {
            !BackupConfig.isGranted(this, it)
        }
        if (missing.isEmpty()) {
            asking = Asking.NOTHING
            askBatteryThenFinish()
        } else {
            askNotifications(missing.toTypedArray())
        }
    }

    private fun askNotifications(permissions: Array<String>) {
        asking = Asking.NOTIFICATIONS
        requestPermissions.launch(permissions)
    }

    private fun askBatteryThenFinish() {
        if (BackgroundAccess.isUnrestricted(this)) {
            finishSetup()
            return
        }
        val prompt = BackgroundAccess.unrestrictedIntent(this)
        if (prompt == null) {
            finishSetup()
            return
        }
        grantStatus.text = getString(R.string.asking_battery)
        try {
            batteryPrompt.launch(prompt)
            armBatteryFallback()
        } catch (_: Exception) {
            if (BackgroundAccess.requestUnrestricted(this)) armBatteryFallback() else finishSetup()
        }
    }

    /**
     * The answer to a permission prompt arrives just before this screen
     * resumes, so arm the fallback after that resume. Arming it earlier would
     * let setup carry on while the battery screen still asks.
     */
    private fun armBatteryFallback() {
        grantButton.post { if (!finishingSetup) waitingForBattery = true }
    }

    private fun finishSetup() {
        if (finishingSetup) return
        finishingSetup = true
        grantButton.isEnabled = false
        grantStatus.text = getString(R.string.checking_folder)
        thread {
            val result = BackupConfig.testSaved(this)
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                if (!result.ok) {
                    finishingSetup = false
                    grantStatus.text = result.message
                    grantButton.isEnabled = true
                    return@runOnUiThread
                }
                BackupPrefs.setAskedMediaExtras(this, true)
                BackupPrefs.setSetupComplete(this, true)
                BackupPrefs.setBackupEnabled(this, true)
                // The periodic work runs its first pass as soon as the Wi-Fi and
                // charging settings allow. runSoon would skip them and send the
                // whole library over mobile data.
                WorkScheduler.schedule(this)
                startActivity(Intent(this, ShellActivity::class.java))
                finish()
            }
        }
    }

    private fun signOut() {
        WorkScheduler.cancel(this)
        BackupPrefs.clearSession(this)
        startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
        finish()
    }
}
