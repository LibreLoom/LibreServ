package net.plainskill.luna

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.ListView
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.button.MaterialButton
import java.util.Locale
import kotlin.concurrent.thread

class FolderPickerActivity : AppCompatActivity() {

    private lateinit var toolbar: MaterialToolbar
    private lateinit var pathLabel: TextView
    private lateinit var status: TextView
    private lateinit var list: ListView
    private lateinit var driveChoices: RadioGroup
    private lateinit var upButton: MaterialButton
    private lateinit var newFolder: MaterialButton
    private lateinit var newPrivateFolder: MaterialButton
    private lateinit var useFolder: MaterialButton

    private var driveId: String = ""
    private var driveLabel: String = ""
    private var path: String = ""
    private var pickingDrive = false
    private var pickForRestore = false
    private var customTitle: String? = null
    private var drives: List<LunaApi.Drive> = emptyList()
    private var folders: List<LunaApi.FileEntry> = emptyList()
    private var busy = false

    private fun currentBaseUrl(): String? = BackupPrefs.baseUrl(this)

    private fun currentToken(): String? = BackupPrefs.token(this)

    private fun returnToSignIn() {
        BackupPrefs.signOutForReconnect(applicationContext)
        startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        driveId = intent.getStringExtra(EXTRA_DRIVE_ID).orEmpty()
        driveLabel = intent.getStringExtra(EXTRA_DRIVE_LABEL).orEmpty()
        path = intent.getStringExtra(EXTRA_START_PATH).orEmpty()
        pickingDrive = intent.getBooleanExtra(EXTRA_PICK_DRIVE, false) || driveId.isBlank()
        pickForRestore = intent.getBooleanExtra(EXTRA_PICK_FOR_RESTORE, false)
        customTitle = intent.getStringExtra(EXTRA_TITLE)

        if (currentBaseUrl().isNullOrBlank() || currentToken().isNullOrBlank()) {
            setResult(Activity.RESULT_CANCELED)
            finish()
            return
        }

        setContentView(R.layout.activity_folder_picker)
        toolbar = findViewById(R.id.folderToolbar)
        pathLabel = findViewById(R.id.folderPath)
        status = findViewById(R.id.folderStatus)
        list = findViewById(R.id.folderList)
        driveChoices = findViewById(R.id.driveChoices)
        upButton = findViewById(R.id.folderUp)
        newFolder = findViewById(R.id.folderNew)
        newPrivateFolder = findViewById(R.id.folderNewPrivate)
        useFolder = findViewById(R.id.folderUse)

        toolbar.setNavigationOnClickListener { finish() }
        upButton.setOnClickListener { button ->
            Haptics.tap(button)
            goUp()
        }
        newFolder.setOnClickListener { button ->
            Haptics.tap(button)
            promptNewFolder(isPrivate = false)
        }
        newPrivateFolder.setOnClickListener { button ->
            Haptics.tap(button)
            promptNewFolder(isPrivate = true)
        }
        useFolder.setOnClickListener { button ->
            Haptics.tap(button)
            useCurrentFolder()
        }
        list.setOnItemClickListener { _, _, position, _ -> onRow(position) }

        if (pickingDrive) {
            showDriveStep()
            loadDrives()
        } else {
            showFolderStep()
            loadFolders()
        }
    }

    private fun showDriveStep() {
        toolbar.title = getString(R.string.setup_drive_title)
        pathLabel.text = getString(R.string.setup_drive_help)
        upButton.visibility = View.GONE
        newFolder.visibility = View.GONE
        newPrivateFolder.visibility = View.GONE
        useFolder.visibility = View.VISIBLE
        useFolder.text = getString(R.string.continue_label)
        list.visibility = View.GONE
        driveChoices.visibility = View.VISIBLE
        useFolder.isEnabled = driveId.isNotBlank() && !busy
    }

    private fun showFolderStep() {
        pickingDrive = false
        toolbar.title = customTitle ?: getString(R.string.setup_folder_title)
        upButton.visibility = View.VISIBLE
        newFolder.visibility = View.VISIBLE
        newPrivateFolder.visibility = View.VISIBLE
        useFolder.visibility = View.VISIBLE
        useFolder.text = getString(R.string.use_this_folder)
        list.visibility = View.VISIBLE
        driveChoices.visibility = View.GONE
        bindPath()
    }

    private fun bindPath() {
        val where = if (path.isEmpty()) getString(R.string.drive_root) else path
        pathLabel.text = getString(R.string.folder_path_fmt, driveLabel.ifBlank { getString(R.string.drive_label) }, where)
        upButton.isEnabled = path.isNotEmpty() && !busy
    }

    private fun setBusy(value: Boolean) {
        busy = value
        upButton.isEnabled = !value && path.isNotEmpty() && !pickingDrive
        newFolder.isEnabled = !value && !pickingDrive
        newPrivateFolder.isEnabled = !value && !pickingDrive
        useFolder.isEnabled = !value && (if (pickingDrive) driveId.isNotBlank() else true)
        list.isEnabled = !value
        driveChoices.isEnabled = !value
    }

    private fun onRow(position: Int) {
        if (busy || pickingDrive) return
        val name = folders.getOrNull(position)?.name ?: return
        Haptics.select(list)
        path = LunaApi.joinPath(path, name)
        loadFolders()
    }

    private fun goUp() {
        if (busy || pickingDrive) return
        path = LunaApi.parentPath(path)
        loadFolders()
    }

    private fun promptNewFolder(isPrivate: Boolean) {
        if (busy || pickingDrive) return
        val input = EditText(this).apply {
            hint = getString(R.string.folder_name_hint)
            setPadding(48, 32, 48, 32)
            setTextColor(getColor(R.color.luna_ink))
            setHintTextColor(getColor(R.color.luna_hint))
        }
        AlertDialog.Builder(this)
            .setTitle(if (isPrivate) R.string.new_private_folder else R.string.new_folder)
            .setMessage(if (isPrivate) R.string.new_private_folder_help else R.string.new_folder_help)
            .setView(input)
            .setNegativeButton(R.string.cancel, null)
            .setPositiveButton(R.string.create) { _, _ ->
                createFolder(input.text.toString(), isPrivate)
            }
            .show()
    }

    private fun createFolder(rawName: String, isPrivate: Boolean) {
        val name = rawName.trim()
        if (name.isEmpty()) {
            status.text = getString(R.string.folder_name_empty)
            return
        }
        if (name.contains('/') || name.contains('\\') || name == "." || name == "..") {
            status.text = getString(R.string.folder_name_invalid)
            return
        }
        setBusy(true)
        status.text = getString(
            if (isPrivate) R.string.creating_private_folder else R.string.creating_folder,
        )
        val dest = LunaApi.joinPath(path, name)
        thread {
            val url = currentBaseUrl()
            val token = currentToken()
            if (url.isNullOrBlank() || token.isNullOrBlank()) {
                runOnUiThread {
                    if (!isFinishing) returnToSignIn()
                }
                return@thread
            }
            try {
                LunaApi.mkdir(url, token, driveId, dest, isPrivate)
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    path = dest
                    setBusy(false)
                    loadFolders()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    setBusy(false)
                    status.text = LunaApi.describeError(e)
                }
            }
        }
    }

    private fun useCurrentFolder() {
        if (busy) return
        if (pickingDrive) {
            if (driveId.isBlank()) {
                status.text = getString(R.string.pick_a_drive_first)
                return
            }
            path = ""
            showFolderStep()
            loadFolders()
            return
        }
        if (driveId.isBlank()) return
        setBusy(true)
        status.text = getString(R.string.checking_folder)
        val chosenDrive = driveId
        val chosenLabel = driveLabel
        val chosenPath = path
        thread {
            val url = currentBaseUrl()
            val token = currentToken()
            if (url.isNullOrBlank() || token.isNullOrBlank()) {
                runOnUiThread {
                    if (!isFinishing) returnToSignIn()
                }
                return@thread
            }
            // A restore only reads from the folder; the write check belongs to
            // choosing a backup destination, not to picking a copy.
            val result = if (pickForRestore) {
                BackupConfig.Result(true, "")
            } else {
                BackupConfig.test(url, token, chosenDrive, chosenPath)
            }
            val isPrivate = if (result.ok) resolvePrivacy(url, token, chosenDrive, chosenPath) else false
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                if (!BackupPrefs.signedIn(this)) {
                    returnToSignIn()
                    return@runOnUiThread
                }
                if (!result.ok) {
                    setBusy(false)
                    status.text = result.message
                    return@runOnUiThread
                }
                setResult(
                    Activity.RESULT_OK,
                    Intent()
                        .putExtra(RESULT_DRIVE_ID, chosenDrive)
                        .putExtra(RESULT_DRIVE_LABEL, chosenLabel)
                        .putExtra(RESULT_FOLDER, chosenPath)
                        .putExtra(RESULT_PRIVATE, isPrivate),
                )
                finish()
            }
        }
    }

    /** Whether the chosen folder is private, from the listing of its parent. */
    private fun resolvePrivacy(url: String, token: String, drive: String, folder: String): Boolean {
        if (folder.isEmpty()) return false
        return try {
            val parent = LunaApi.parentPath(folder)
            val name = folder.substringAfterLast('/')
            LunaApi.listFiles(url, token, drive, parent)
                .firstOrNull { it.name == name }
                ?.let { it.isPrivate || it.inPrivate } == true
        } catch (_: Exception) {
            false
        }
    }

    private fun loadDrives() {
        setBusy(true)
        status.text = getString(R.string.loading_drives)
        thread {
            val url = currentBaseUrl()
            val token = currentToken()
            if (url.isNullOrBlank() || token.isNullOrBlank()) {
                runOnUiThread {
                    if (!isFinishing) returnToSignIn()
                }
                return@thread
            }
            try {
                val listDrives = LunaApi.listDrives(url, token)
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    drives = listDrives
                    folders = emptyList()
                    bindDriveChoices()
                    status.text = if (listDrives.isEmpty()) {
                        getString(R.string.no_drives)
                    } else {
                        getString(R.string.tap_a_drive)
                    }
                    setBusy(false)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    drives = emptyList()
                    bindDriveChoices()
                    status.text = LunaApi.describeError(e)
                    setBusy(false)
                }
            }
        }
    }

    private fun loadFolders() {
        setBusy(true)
        bindPath()
        status.text = getString(R.string.loading_folders)
        thread {
            val url = currentBaseUrl()
            val token = currentToken()
            if (url.isNullOrBlank() || token.isNullOrBlank()) {
                runOnUiThread {
                    if (!isFinishing) returnToSignIn()
                }
                return@thread
            }
            try {
                val entries = LunaApi.listFiles(url, token, driveId, path)
                    .filter { it.isDir }
                    .sortedWith { a, b -> a.name.lowercase(Locale.US).compareTo(b.name.lowercase(Locale.US)) }
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    folders = entries
                    bindRows(entries)
                    status.text = if (entries.isEmpty()) {
                        getString(R.string.folder_empty)
                    } else {
                        getString(R.string.tap_a_folder)
                    }
                    setBusy(false)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    folders = emptyList()
                    bindRows(emptyList())
                    status.text = LunaApi.describeError(e)
                    setBusy(false)
                }
            }
        }
    }

    private fun bindRows(entries: List<LunaApi.FileEntry>) {
        val rowLayout = R.layout.item_browse_row
        list.adapter = object : ArrayAdapter<LunaApi.FileEntry>(this, rowLayout, R.id.rowLabel, entries) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val view = super.getView(position, convertView, parent)
                val entry = getItem(position)
                view.findViewById<TextView>(R.id.rowLabel).text = entry?.name.orEmpty()
                view.findViewById<View>(R.id.rowLock).visibility =
                    if (entry?.isPrivate == true || entry?.inPrivate == true) View.VISIBLE else View.GONE
                return view
            }
        }
    }

    private fun bindDriveChoices() {
        driveChoices.setOnCheckedChangeListener(null)
        driveChoices.removeAllViews()
        drives.forEach { drive ->
            val row = layoutInflater.inflate(R.layout.item_choice_row, driveChoices, false) as RadioButton
            row.id = View.generateViewId()
            row.text = drive.displayName
            row.tag = drive.id
            row.isEnabled = drive.unavailable == null
            row.isChecked = drive.id == driveId
            driveChoices.addView(row)
        }
        driveChoices.setOnCheckedChangeListener { group, checkedId ->
            val row = group.findViewById<RadioButton>(checkedId) ?: return@setOnCheckedChangeListener
            val drive = drives.firstOrNull { it.id == row.tag } ?: return@setOnCheckedChangeListener
            Haptics.select(driveChoices)
            driveId = drive.id
            driveLabel = drive.label
            useFolder.isEnabled = !busy
        }
        useFolder.isEnabled = !busy && driveId.isNotBlank()
    }

    companion object {
        const val EXTRA_DRIVE_ID = "drive_id"
        const val EXTRA_DRIVE_LABEL = "drive_label"
        const val EXTRA_START_PATH = "start_path"
        const val EXTRA_PICK_DRIVE = "pick_drive"
        const val EXTRA_PICK_FOR_RESTORE = "pick_for_restore"
        const val EXTRA_TITLE = "title"
        const val RESULT_DRIVE_ID = "drive_id"
        const val RESULT_DRIVE_LABEL = "drive_label"
        const val RESULT_FOLDER = "folder"
        const val RESULT_PRIVATE = "private"

        fun intent(
            activity: Activity,
            pickDrive: Boolean,
            driveId: String? = BackupPrefs.driveId(activity),
            driveLabel: String? = BackupPrefs.driveLabel(activity),
            startPath: String = BackupPrefs.folderPrefix(activity),
            pickForRestore: Boolean = false,
            title: String? = null,
        ): Intent {
            return Intent(activity, FolderPickerActivity::class.java)
                .putExtra(EXTRA_DRIVE_ID, driveId.orEmpty())
                .putExtra(EXTRA_DRIVE_LABEL, driveLabel.orEmpty())
                .putExtra(EXTRA_START_PATH, startPath)
                .putExtra(EXTRA_PICK_DRIVE, pickDrive)
                .putExtra(EXTRA_PICK_FOR_RESTORE, pickForRestore)
                .apply { if (title != null) putExtra(EXTRA_TITLE, title) }
        }
    }
}
