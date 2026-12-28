package net.plainskill.luna

import android.app.Activity
import android.app.Dialog
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.ContactsContract
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.PathInterpolator
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.transition.ChangeBounds
import androidx.transition.Fade
import androidx.transition.TransitionManager
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.button.MaterialButton
import com.google.android.material.progressindicator.LinearProgressIndicator
import org.json.JSONArray
import kotlin.concurrent.thread

/**
 * One full-screen restore task with four content states: finding, confirm,
 * restoring and result. Toolbar back cancels finding and confirm, asks before
 * stopping a restore, and finishes the result.
 */
class RestoreActivity : AppCompatActivity() {

    private lateinit var toolbar: MaterialToolbar
    private lateinit var root: ViewGroup
    private lateinit var stateFinding: View
    private lateinit var stateList: View
    private lateinit var stateConfirm: View
    private lateinit var stateRestoring: View
    private lateinit var stateResult: View
    private lateinit var stateFailure: View
    private lateinit var copyList: LinearLayout
    private lateinit var listHeading: TextView
    private lateinit var listBody: TextView
    private lateinit var listNoneCard: View
    private lateinit var listNoneBody: TextView
    private lateinit var listTryAgain: MaterialButton
    private lateinit var listChooseFolder: MaterialButton
    private lateinit var listChooseFolderLink: MaterialButton
    private lateinit var confirmTitle: TextView
    private lateinit var confirmFrom: TextView
    private lateinit var confirmSize: TextView
    private lateinit var confirmAccountValue: TextView
    private lateinit var confirmPhotos: TextView
    private lateinit var confirmNote: TextView
    private lateinit var restoringCount: TextView
    private lateinit var restoringLabel: TextView
    private lateinit var restoringBar: LinearProgressIndicator
    private lateinit var resultTitle: TextView
    private lateinit var resultBody: TextView
    private lateinit var resultAdded: TextView
    private lateinit var resultMerged: TextView
    private lateinit var resultLeft: TextView
    private lateinit var resultLeftBlock: View
    private lateinit var resultLeftLine: TextView
    private lateinit var resultShowNames: MaterialButton
    private lateinit var resultNames: View
    private lateinit var resultNamesText: TextView
    private lateinit var resultKeepCard: View
    private lateinit var resultKeepSwitch: androidx.appcompat.widget.SwitchCompat
    private lateinit var resultKeepBody: TextView
    private lateinit var resultTryAgain: MaterialButton
    private lateinit var resultDone: MaterialButton
    private lateinit var resultDoneLink: MaterialButton
    private lateinit var resultOpenContacts: MaterialButton
    private lateinit var failureBody: TextView
    private lateinit var failureTryAgain: MaterialButton

    private var currentState: View? = null
    private var pendingCopy: ContactsCopy? = null
    private var accounts: List<ContactAccount> = emptyList()
    private var selectedAccount: ContactAccount? = null
    private var accountChosenByUser = false
    private var accountsLoading = false
    private var startAfterAccounts = false
    private var reloadAccountsAfterLoad = false
    private var openAccountAfterLoad = false
    private var accountDialog: Dialog? = null
    private var accountDialogClosing = false
    private var searching = false
    private var polling = false
    private var lastResult: RestoreResult? = null
    private var namesOpen = false
    private var startedAt = 0L
    private var keepBinding = false

    private val handler = Handler(Looper.getMainLooper())
    private val poll = object : Runnable {
        override fun run() {
            if (!polling) return
            val state = ContactsRestoreProgress.state
            when {
                state.active -> {
                    updateRestoring(state.processed, state.total)
                    handler.postDelayed(this, 250L)
                }
                state.error != null -> {
                    polling = false
                    clearKeepScreenOn()
                    showFailure(state.error.orEmpty())
                }
                state.result != null -> {
                    polling = false
                    clearKeepScreenOn()
                    showResult(state.result)
                }
                else -> {
                    // WorkManager can take a moment to pick the job up. If it
                    // never does, say so instead of showing a dead progress bar.
                    if (startedAt > 0L && android.os.SystemClock.elapsedRealtime() - startedAt > 30_000L) {
                        polling = false
                        startedAt = 0L
                        clearKeepScreenOn()
                        showFailure(getString(R.string.restore_failed_title))
                    } else {
                        handler.postDelayed(this, 250L)
                    }
                }
            }
        }
    }

    private val pickFolder = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@registerForActivityResult
        val data = result.data ?: return@registerForActivityResult
        val driveId = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_ID) ?: return@registerForActivityResult
        val driveLabel = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_LABEL).orEmpty()
        val folder = data.getStringExtra(FolderPickerActivity.RESULT_FOLDER).orEmpty()
        loadPickedFolder(driveId, driveLabel, folder)
    }

    private val requestRestorePermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            if (hasRestorePermissions()) {
                // Reading accounts was impossible before the grant. Load them
                // once so the "most contacts" default can apply, then start.
                if (accounts.size <= 1 && !accountChosenByUser) {
                    startAfterAccounts = true
                    loadAccounts(force = true)
                } else {
                    startRestore()
                }
            } else {
                bindConfirmNote()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_restore)
        bindViews()
        toolbar.setNavigationOnClickListener { handleBack() }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = handleBack()
        })

        val fromNotification = intent.getBooleanExtra(EXTRA_RUNNING, false)
        // A rotation keeps the live restore and its result; a fresh launch for
        // a copy or the finder starts clean.
        val before = ContactsRestoreProgress.state
        if (!fromNotification && savedInstanceState == null && !before.active) {
            ContactsRestoreProgress.clear()
        }
        val restoredCopy = savedInstanceState?.getString(STATE_COPY)?.let { ContactsCopy.fromJson(it) }
        if (restoredCopy != null) pendingCopy = restoredCopy
        savedInstanceState?.getString(STATE_ACCOUNT_TYPE)?.let { type ->
            selectedAccount = ContactAccount(
                type.ifEmpty { null },
                savedInstanceState.getString(STATE_ACCOUNT_NAME),
                savedInstanceState.getString(STATE_ACCOUNT_LABEL).orEmpty(),
                savedInstanceState.getString(STATE_ACCOUNT_DETAIL).orEmpty(),
                savedInstanceState.getInt(STATE_ACCOUNT_CONTACTS),
            )
            accountChosenByUser = savedInstanceState.getBoolean(STATE_ACCOUNT_CHOSEN, false)
        }
        val state = ContactsRestoreProgress.state
        when {
            state.active -> showRestoring()
            state.result != null -> showResult(state.result)
            state.error != null -> showFailure(state.error.orEmpty())
            else -> {
                val copy = intent.getStringExtra(EXTRA_COPY)?.let { ContactsCopy.fromJson(it) } ?: restoredCopy
                val copies = parseCopies(intent.getStringExtra(EXTRA_COPIES))
                when {
                    copy != null -> showConfirm(copy)
                    copies.isNotEmpty() -> showList(copies, null)
                    else -> showFinding()
                }
            }
        }

        listTryAgain.setOnClickListener { button ->
            Haptics.tap(button)
            showFinding()
        }
        listChooseFolder.setOnClickListener { button ->
            Haptics.tap(button)
            chooseFolder()
        }
        listChooseFolderLink.setOnClickListener { link ->
            Haptics.tap(link)
            chooseFolder()
        }
        findViewById<View>(R.id.confirmRestore).setOnClickListener { button ->
            Haptics.tap(button)
            ensurePermissionsThenStart()
        }
        findViewById<View>(R.id.confirmCancel).setOnClickListener { button ->
            Haptics.tap(button)
            finish()
        }
        findViewById<View>(R.id.confirmAccountRow).setOnClickListener { row ->
            Haptics.tap(row)
            showAccountDialog()
        }
        findViewById<View>(R.id.restoringStop).setOnClickListener { confirmStop() }
        resultTryAgain.setOnClickListener { button ->
            Haptics.tap(button)
            startRestore()
        }
        resultDone.setOnClickListener { button ->
            Haptics.tap(button)
            finishResult()
        }
        resultDoneLink.setOnClickListener { link ->
            Haptics.tap(link)
            finishResult()
        }
        resultShowNames.setOnClickListener { link ->
            Haptics.tap(link)
            toggleNames()
        }
        resultKeepSwitch.setOnCheckedChangeListener { switch, _ ->
            if (!keepBinding) Haptics.tap(switch)
        }
        failureTryAgain.setOnClickListener { button ->
            Haptics.tap(button)
            retryCopy()
        }
        findViewById<View>(R.id.failureCancel).setOnClickListener { finish() }
        resultOpenContacts.setOnClickListener { openContacts() }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingCopy?.let { outState.putString(STATE_COPY, it.toJson()) }
        selectedAccount?.let { account ->
            outState.putString(STATE_ACCOUNT_TYPE, account.type.orEmpty())
            outState.putString(STATE_ACCOUNT_NAME, account.name.orEmpty())
            outState.putString(STATE_ACCOUNT_LABEL, account.label)
            outState.putString(STATE_ACCOUNT_DETAIL, account.detail)
            outState.putInt(STATE_ACCOUNT_CONTACTS, account.contacts)
            outState.putBoolean(STATE_ACCOUNT_CHOSEN, accountChosenByUser)
        }
    }

    override fun onStart() {
        super.onStart()
        if (currentState !== stateRestoring) return
        val state = ContactsRestoreProgress.state
        when {
            state.active -> {
                addKeepScreenOn()
                polling = true
                handler.removeCallbacks(poll)
                handler.post(poll)
            }
            state.result != null -> showResult(state.result)
            state.error != null -> showFailure(state.error.orEmpty())
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!intent.getBooleanExtra(EXTRA_RUNNING, false)) return
        val state = ContactsRestoreProgress.state
        when {
            state.active -> showRestoring()
            state.result != null -> showResult(state.result)
            state.error != null -> showFailure(state.error.orEmpty())
        }
    }

    override fun onStop() {
        polling = false
        handler.removeCallbacks(poll)
        clearKeepScreenOn()
        super.onStop()
    }

    override fun onDestroy() {
        polling = false
        handler.removeCallbacks(poll)
        // A dialog still attached here would leak the activity's window.
        accountDialog?.dismiss()
        accountDialog = null
        accountDialogClosing = false
        super.onDestroy()
    }

    private fun bindViews() {
        toolbar = findViewById(R.id.restoreToolbar)
        root = findViewById(R.id.restoreRoot)
        stateFinding = findViewById(R.id.stateFinding)
        stateList = findViewById(R.id.stateList)
        stateConfirm = findViewById(R.id.stateConfirm)
        stateRestoring = findViewById(R.id.stateRestoring)
        stateResult = findViewById(R.id.stateResult)
        stateFailure = findViewById(R.id.stateFailure)
        copyList = findViewById(R.id.copyList)
        listHeading = findViewById(R.id.listHeading)
        listBody = findViewById(R.id.listBody)
        listNoneCard = findViewById(R.id.listNoneCard)
        listNoneBody = findViewById(R.id.listNoneBody)
        listTryAgain = findViewById(R.id.listTryAgain)
        listChooseFolder = findViewById(R.id.listChooseFolder)
        listChooseFolderLink = findViewById<MaterialButton>(R.id.listChooseFolderLink)
        confirmTitle = findViewById(R.id.confirmTitle)
        confirmFrom = findViewById(R.id.confirmFrom)
        confirmSize = findViewById(R.id.confirmSize)
        confirmAccountValue = findViewById(R.id.confirmAccountValue)
        confirmPhotos = findViewById(R.id.confirmPhotos)
        confirmNote = findViewById(R.id.confirmNote)
        restoringCount = findViewById(R.id.restoringCount)
        restoringLabel = findViewById(R.id.restoringLabel)
        restoringBar = findViewById(R.id.restoringBar)
        resultTitle = findViewById(R.id.resultTitle)
        resultBody = findViewById(R.id.resultBody)
        resultAdded = findViewById(R.id.resultAdded)
        resultMerged = findViewById(R.id.resultMerged)
        resultLeft = findViewById(R.id.resultLeft)
        resultLeftBlock = findViewById(R.id.resultLeftBlock)
        resultLeftLine = findViewById(R.id.resultLeftLine)
        resultShowNames = findViewById<MaterialButton>(R.id.resultShowNames)
        resultNames = findViewById(R.id.resultNames)
        resultNamesText = findViewById(R.id.resultNamesText)
        resultKeepCard = findViewById(R.id.resultKeepCard)
        resultKeepSwitch = findViewById(R.id.resultKeepSwitch)
        resultKeepBody = findViewById(R.id.resultKeepBody)
        resultTryAgain = findViewById(R.id.resultTryAgain)
        resultDone = findViewById(R.id.resultDone)
        resultDoneLink = findViewById<MaterialButton>(R.id.resultDoneLink)
        resultOpenContacts = findViewById<MaterialButton>(R.id.resultOpenContacts)
        failureBody = findViewById(R.id.failureBody)
        failureTryAgain = findViewById(R.id.failureTryAgain)
    }

    private fun showState(view: View) {
        if (currentState === view) return
        if (currentState != null) {
            TransitionManager.beginDelayedTransition(root, Fade().apply { duration = 150 })
        }
        for (state in listOf(stateFinding, stateList, stateConfirm, stateRestoring, stateResult, stateFailure)) {
            state.visibility = if (state === view) View.VISIBLE else View.GONE
        }
        currentState = view
    }

    private fun parseCopies(raw: String?): List<ContactsCopy> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull { ContactsCopy.fromJson(array.getString(it)) }
        } catch (_: Exception) {
            emptyList()
        }
    }

    // ----- Finding -----------------------------------------------------------

    private fun showFinding() {
        showState(stateFinding)
        if (searching) return
        searching = true
        val ctx = applicationContext
        thread {
            val found = try {
                ContactsFinder.find(ctx)
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    searching = false
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    showList(emptyList(), LunaApi.describeError(e))
                }
                return@thread
            }
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                searching = false
                showList(found, null)
            }
        }
    }

    private fun showList(copies: List<ContactsCopy>, error: String?) {
        showState(stateList)
        copyList.removeAllViews()
        val empty = copies.isEmpty()
        listHeading.visibility = if (empty) View.GONE else View.VISIBLE
        listBody.visibility = if (empty) View.GONE else View.VISIBLE
        listNoneCard.visibility = if (empty) View.VISIBLE else View.GONE
        listChooseFolderLink.visibility = if (empty) View.GONE else View.VISIBLE
        if (empty) {
            listNoneBody.text = error ?: getString(R.string.restore_found_none_body)
            listTryAgain.visibility = if (error != null) View.VISIBLE else View.GONE
            return
        }
        listBody.setText(R.string.restore_found_copies)
        for (copy in copies) {
            val card = layoutInflater.inflate(R.layout.view_choice_card, copyList, false)
            card.findViewById<TextView>(R.id.choiceTitle).text = copy.device
            val facts = buildList {
                add(Formats.copyDate(copy.whenAt))
                val line = Formats.copyLine(copy.contacts, copy.bytes)
                if (line.isNotBlank()) add(line)
                if (copy.folder.isNotBlank()) add(copy.folder)
            }.joinToString("\n")
            card.findViewById<TextView>(R.id.choiceBody).text = facts
            card.contentDescription = "${copy.device}. ${facts.replace("\n", ", ")}"
            card.setOnClickListener {
                Haptics.select(card)
                showConfirm(copy)
            }
            copyList.addView(card)
        }
    }

    private fun chooseFolder() {
        pickFolder.launch(
            FolderPickerActivity.intent(
                this,
                pickDrive = true,
                driveId = null,
                driveLabel = null,
                startPath = "",
                pickForRestore = true,
                title = getString(R.string.setup_folder_title_contacts),
            ),
        )
    }

    private fun loadPickedFolder(driveId: String, driveLabel: String, folder: String) {
        showState(stateFinding)
        val ctx = applicationContext
        thread {
            val copy = try {
                ContactsFinder.inFolder(ctx, driveId, driveLabel, folder)
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    if (returnToSignInOnAuthError(e)) return@runOnUiThread
                    showList(emptyList(), LunaApi.describeError(e))
                }
                return@thread
            }
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                if (copy != null) {
                    showConfirm(copy)
                } else {
                    showList(emptyList(), getString(R.string.restore_no_vcard))
                }
            }
        }
    }

    // ----- Confirm -----------------------------------------------------------

    private fun showConfirm(copy: ContactsCopy) {
        pendingCopy = copy
        showState(stateConfirm)
        val count = copy.contacts
        confirmTitle.text = if (count != null && count > 0) {
            resources.getQuantityString(R.plurals.restore_confirm_title, count, count)
        } else {
            getString(R.string.restore_confirm_bare)
        }
        confirmFrom.text = if (copy.sidecar != null) {
            getString(R.string.restore_from_device, copy.device, Formats.copyDate(copy.whenAt))
        } else {
            getString(R.string.restore_from_file, Formats.copyDate(copy.whenAt))
        }
        confirmSize.text = if (copy.bytes > 0) Formats.size(copy.bytes) else getString(R.string.restore_size_unknown)
        confirmPhotos.setText(
            if (copy.sidecar?.photos == false) R.string.restore_photos_missing else R.string.restore_photos_value,
        )
        bindConfirmNote()
        bindAccountValue()
        if (accounts.isEmpty()) loadAccounts()
    }

    private fun bindConfirmNote() {
        confirmNote.setText(
            if (hasRestorePermissions()) R.string.restore_note else R.string.restore_permission_note,
        )
    }

    private fun hasRestorePermissions(): Boolean =
        BackupConfig.hasContactsAccess(this) && BackupConfig.hasContactsWriteAccess(this)

    private fun bindAccountValue() {
        val account = selectedAccount ?: ContactAccount(
            null, null,
            getString(R.string.account_this_phone),
            getString(R.string.account_this_phone_body),
            0,
        )
        confirmAccountValue.text = if (account.isLocal) {
            account.label
        } else if (account.detail.isBlank()) {
            account.label
        } else {
            "${account.label} - ${account.detail}"
        }
    }

    private fun loadAccounts(force: Boolean = false) {
        if (accountsLoading) {
            if (force) reloadAccountsAfterLoad = true
            return
        }
        if (!force && accounts.isNotEmpty()) return
        accountsLoading = true
        val ctx = applicationContext
        thread {
            val list = runCatching { ContactsRestore.accounts(ctx) }.getOrDefault(emptyList())
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                accountsLoading = false
                accounts = list.ifEmpty {
                    listOf(
                        ContactAccount(
                            null, null,
                            getString(R.string.account_this_phone),
                            getString(R.string.account_this_phone_body),
                            0,
                        ),
                    )
                }
                if (!accountChosenByUser || selectedAccount == null) {
                    selectedAccount = accounts.maxByOrNull { it.contacts } ?: accounts.first()
                }
                bindAccountValue()
                if (reloadAccountsAfterLoad) {
                    reloadAccountsAfterLoad = false
                    loadAccounts(force = true)
                } else if (startAfterAccounts) {
                    startAfterAccounts = false
                    startRestore()
                } else if (openAccountAfterLoad) {
                    openAccountAfterLoad = false
                    if (currentState === stateConfirm) showAccountDialog()
                }
            }
        }
    }

    private fun showAccountDialog() {
        if (accountDialog?.isShowing == true) return
        val options = accounts
        if (options.isEmpty()) {
            // The contacts read is still running: open the picker when it has
            // answers instead of losing the tap.
            openAccountAfterLoad = true
            loadAccounts()
            return
        }
        val view = layoutInflater.inflate(R.layout.dialog_account_choice, null)
        val list = view.findViewById<RadioGroup>(R.id.accountList)
        val card = view.findViewById<View>(R.id.accountCard)
        val scrim = view.findViewById<View>(R.id.accountScrim)
        val dialog = Dialog(this)
        var checkedId = View.NO_ID
        options.forEachIndexed { index, account ->
            val row = layoutInflater.inflate(R.layout.item_choice_row, list, false) as RadioButton
            row.id = View.generateViewId()
            row.text = "${account.label}\n${account.detail}"
            if (account == selectedAccount) checkedId = row.id
            row.setOnClickListener {
                if (accountDialogClosing) return@setOnClickListener
                Haptics.select(list)
                selectedAccount = options.getOrNull(index)
                accountChosenByUser = true
                bindAccountValue()
                closeAccountDialog()
            }
            list.addView(row)
        }
        // Check through the group, not the button: a row checked before
        // addView leaves the group's own checked id unset, so choosing another
        // account would never turn the first one off.
        if (checkedId != View.NO_ID) list.check(checkedId)

        dialog.setContentView(view)
        // The scrim handles every way out so they can all animate.
        dialog.setCancelable(false)
        dialog.setCanceledOnTouchOutside(false)
        dialog.window?.let { window ->
            window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            // The scrim is drawn in the content, so the window adds no dim of
            // its own, and the platform's dialog animation would fight ours.
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            window.setWindowAnimations(0)
            window.setLayout(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        // First frame of the entrance, set before the window is added so
        // nothing flashes at full size.
        card.alpha = 0f
        card.scaleX = DIALOG_ENTER_SCALE
        card.scaleY = DIALOG_ENTER_SCALE
        scrim.alpha = 0f

        view.findViewById<View>(R.id.accountCancel).setOnClickListener {
            if (!accountDialogClosing) closeAccountDialog()
        }
        // A tap beside the card dismisses, the way the web modal's overlay does.
        view.findViewById<View>(R.id.accountTouchArea).setOnClickListener {
            if (!accountDialogClosing) closeAccountDialog()
        }
        dialog.setOnKeyListener { _, keyCode, event ->
            if (keyCode == KeyEvent.KEYCODE_BACK) {
                if (event.action == KeyEvent.ACTION_UP && !accountDialogClosing) {
                    closeAccountDialog()
                }
                true
            } else {
                false
            }
        }
        dialog.setOnDismissListener {
            if (accountDialog === dialog) {
                accountDialog = null
                accountDialogClosing = false
            }
        }
        accountDialog = dialog
        accountDialogClosing = false
        dialog.show()

        card.animate()
            .alpha(1f)
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(DIALOG_ENTER_MS)
            .setInterpolator(PathInterpolator(0.05f, 0.7f, 0.1f, 1f))
            .start()
        scrim.animate()
            .alpha(1f)
            .setDuration(DIALOG_ENTER_MS)
            .setInterpolator(PathInterpolator(0f, 0f, 0f, 1f))
            .start()
    }

    /** Spins the card back out, then dismisses. Mirrors the web's m-dialog exit. */
    private fun closeAccountDialog() {
        val dialog = accountDialog ?: return
        if (accountDialogClosing) return
        accountDialogClosing = true
        val card = dialog.findViewById<View>(R.id.accountCard)
        val scrim = dialog.findViewById<View>(R.id.accountScrim)
        if (card == null || scrim == null || !dialog.isShowing) {
            dialog.dismiss()
            return
        }
        card.animate()
            .alpha(0f)
            .scaleX(DIALOG_EXIT_SCALE)
            .scaleY(DIALOG_EXIT_SCALE)
            .setDuration(DIALOG_EXIT_MS)
            .setInterpolator(PathInterpolator(0.3f, 0f, 0.8f, 0.15f))
            .withEndAction {
                if (dialog.isShowing && !isFinishing && !isDestroyed) dialog.dismiss()
            }
            .start()
        scrim.animate()
            .alpha(0f)
            .setDuration(DIALOG_EXIT_MS)
            .setInterpolator(PathInterpolator(0.3f, 0f, 1f, 1f))
            .start()
    }

    private fun ensurePermissionsThenStart() {
        if (hasRestorePermissions()) {
            startRestore()
        } else {
            requestRestorePermissions.launch(BackupConfig.contactsRestorePermissions())
        }
    }

    // ----- Restoring ---------------------------------------------------------

    private fun startRestore() {
        val copy = pendingCopy ?: return
        val account = selectedAccount ?: ContactAccount(
            null, null,
            getString(R.string.account_this_phone),
            getString(R.string.account_this_phone_body),
            0,
        )
        val input = Data.Builder()
            .putString(ContactsRestoreWorker.KEY_DRIVE_ID, copy.driveId)
            .putString(ContactsRestoreWorker.KEY_DRIVE_LABEL, copy.driveLabel)
            .putString(ContactsRestoreWorker.KEY_FOLDER, copy.folder)
            .putString(ContactsRestoreWorker.KEY_VCF_PATH, copy.vcfPath)
            .apply {
                copy.sidecar?.let { putString(ContactsRestoreWorker.KEY_SIDECAR, it.toJson()) }
                account.type?.let { putString(ContactsRestoreWorker.KEY_ACCOUNT_TYPE, it) }
                account.name?.let { putString(ContactsRestoreWorker.KEY_ACCOUNT_NAME, it) }
            }
            .build()
        val request = OneTimeWorkRequestBuilder<ContactsRestoreWorker>()
            .setInputData(input)
            .build()
        ContactsRestoreProgress.clear()
        WorkManager.getInstance(this).enqueueUniqueWork(
            ContactsRestoreWorker.WORK,
            ExistingWorkPolicy.REPLACE,
            request,
        )
        showRestoring()
    }

    private fun showRestoring() {
        showState(stateRestoring)
        addKeepScreenOn()
        namesOpen = false
        startedAt = android.os.SystemClock.elapsedRealtime()
        val total = pendingCopy?.contacts ?: 0
        updateRestoring(0, total)
        polling = true
        handler.removeCallbacks(poll)
        handler.postDelayed(poll, 250L)
    }

    private fun updateRestoring(processed: Int, total: Int) {
        val count = total.coerceAtLeast(0)
        restoringCount.text = processed.toString()
        if (count > 0) {
            restoringLabel.text = resources.getQuantityString(
                R.plurals.restore_progress_count,
                count,
                processed,
                count,
            )
            restoringBar.isIndeterminate = false
            restoringBar.max = count
            restoringBar.progress = processed.coerceAtMost(count)
        } else {
            restoringLabel.setText(R.string.restore_restoring)
            restoringBar.isIndeterminate = true
        }
        restoringBar.contentDescription = restoringLabel.text
    }

    private fun confirmStop() {
        Haptics.reject(findViewById(R.id.restoringStop))
        val added = ContactsRestoreProgress.state.added
        val message = resources.getQuantityString(R.plurals.restore_stop_body, added, added)
        AlertDialog.Builder(this)
            .setTitle(R.string.restore_stop_title)
            .setMessage(message)
            .setNegativeButton(R.string.restore_stop_keep, null)
            .setPositiveButton(R.string.restore_stop) { _, _ ->
                WorkManager.getInstance(this).cancelUniqueWork(ContactsRestoreWorker.WORK)
            }
            .show()
    }

    private fun addKeepScreenOn() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun clearKeepScreenOn() {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    // ----- Result ------------------------------------------------------------

    private fun showResult(result: RestoreResult) {
        lastResult = result
        Haptics.success(resultTitle)
        showState(stateResult)
        namesOpen = false
        resultNames.visibility = View.GONE
        resultShowNames.setText(R.string.restore_show_names)
        resultAdded.text = result.added.toString()
        resultMerged.text = result.merged.toString()
        resultLeft.text = result.left.toString()
        val partial = result.partial
        if (partial) {
            resultTitle.text = resources.getQuantityString(
                R.plurals.restore_partial_title,
                result.total.coerceAtLeast(0),
                result.processed,
                result.total,
            )
            resultBody.visibility = View.VISIBLE
            resultBody.setText(
                if (result.stopped) R.string.restore_stopped_body else R.string.restore_partial_body,
            )
            resultTryAgain.visibility = View.VISIBLE
            resultDone.visibility = View.GONE
            resultDoneLink.visibility = View.VISIBLE
            resultKeepCard.visibility = View.GONE
        } else {
            resultTitle.text = resources.getQuantityString(
                R.plurals.restore_result_title,
                result.total.coerceAtLeast(0),
                result.total,
            )
            resultBody.visibility = View.GONE
            resultTryAgain.visibility = View.GONE
            resultDone.visibility = View.VISIBLE
            resultDoneLink.visibility = View.GONE
            resultKeepCard.visibility = if (result.writable && pendingCopy != null) View.VISIBLE else View.GONE
            keepBinding = true
            resultKeepSwitch.isChecked = true
            keepBinding = false
            val folder = pendingCopy?.folder?.ifEmpty { getString(R.string.drive_root) }.orEmpty()
            resultKeepBody.text = getString(R.string.restore_keep_body, folder)
        }

        if (result.left > 0) {
            resultLeftBlock.visibility = View.VISIBLE
            resultLeftLine.text = resources.getQuantityString(
                R.plurals.restore_left_count,
                result.left,
                result.left,
            )
            val names = result.leftNames.joinToString("\n")
            val more = if (result.leftMore > 0) {
                getString(R.string.restore_and_more, result.leftMore)
            } else {
                ""
            }
            resultNamesText.text = listOf(names, more).filter { it.isNotBlank() }.joinToString("\n")
        } else {
            resultLeftBlock.visibility = View.GONE
        }

        val contactsIntent = Intent(Intent.ACTION_VIEW).setType(ContactsContract.Contacts.CONTENT_TYPE)
        resultOpenContacts.visibility =
            if (contactsIntent.resolveActivity(packageManager) != null) View.VISIBLE else View.GONE
    }

    private fun toggleNames() {
        namesOpen = !namesOpen
        resultShowNames.setText(if (namesOpen) R.string.restore_hide_names else R.string.restore_show_names)
        TransitionManager.beginDelayedTransition(
            resultNames.parent as ViewGroup,
            ChangeBounds().apply { duration = 150 },
        )
        resultNames.visibility = if (namesOpen) View.VISIBLE else View.GONE
    }

    private fun finishResult() {
        val result = lastResult
        val copy = pendingCopy
        if (result != null && !result.partial && result.writable && copy != null) {
            if (resultKeepSwitch.isChecked) {
                BackupPrefs.setTarget(
                    this,
                    BackupFeature.CONTACTS,
                    BackupTarget(copy.driveId, copy.driveLabel, copy.folder, copy.isPrivate),
                    enabled = true,
                )
                WorkScheduler.schedule(this, BackupFeature.CONTACTS)
            } else {
                val existing = BackupPrefs.target(this, BackupFeature.CONTACTS)
                if (existing?.driveId == copy.driveId && existing.folder == copy.folder.trim().trim('/')) {
                    BackupPrefs.setEnabled(this, BackupFeature.CONTACTS, false)
                    WorkScheduler.schedule(this, BackupFeature.CONTACTS)
                }
            }
        }
        setResult(Activity.RESULT_OK)
        finish()
    }

    private fun openContacts() {
        try {
            startActivity(Intent(Intent.ACTION_VIEW).setType(ContactsContract.Contacts.CONTENT_TYPE))
        } catch (_: Exception) {
        }
    }

    // ----- Failure -----------------------------------------------------------

    /** Re-read the sidecar before retrying: the copy may have finished writing. */
    private fun retryCopy() {
        val copy = pendingCopy ?: run {
            showFinding()
            return
        }
        showState(stateFinding)
        val ctx = applicationContext
        thread {
            val fresh = runCatching {
                ContactsFinder.inFolder(ctx, copy.driveId, copy.driveLabel, copy.folder)
            }.getOrNull()
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                showConfirm(fresh ?: copy)
            }
        }
    }

    private fun showFailure(message: String) {
        Haptics.reject(failureBody)
        showState(stateFailure)
        failureBody.text = message
    }

    private fun handleBack() {
        when (currentState) {
            stateRestoring -> confirmStop()
            stateResult -> {
                // The setup flow treats a finished restore as the contacts step
                // being done, whether the person taps Done or the toolbar back.
                setResult(Activity.RESULT_OK)
                finish()
            }
            else -> finish()
        }
    }

    companion object {
        private const val EXTRA_COPY = "copy"
        private const val EXTRA_COPIES = "copies"
        private const val EXTRA_RUNNING = "running"
        private const val STATE_COPY = "state_copy"
        private const val STATE_ACCOUNT_TYPE = "state_account_type"
        private const val STATE_ACCOUNT_NAME = "state_account_name"
        private const val STATE_ACCOUNT_LABEL = "state_account_label"
        private const val STATE_ACCOUNT_DETAIL = "state_account_detail"
        private const val STATE_ACCOUNT_CONTACTS = "state_account_contacts"
        private const val STATE_ACCOUNT_CHOSEN = "state_account_chosen"

        // luna web's m-dialog: enter 200ms emphasized decelerate from 0.92,
        // exit 150ms emphasized accelerate to 0.96.
        private const val DIALOG_ENTER_MS = 200L
        private const val DIALOG_EXIT_MS = 150L
        private const val DIALOG_ENTER_SCALE = 0.92f
        private const val DIALOG_EXIT_SCALE = 0.96f

        fun intentForFinding(context: android.content.Context): Intent =
            Intent(context, RestoreActivity::class.java)

        fun intentForFinding(context: android.content.Context, copies: List<ContactsCopy>): Intent {
            val array = JSONArray()
            copies.forEach { array.put(org.json.JSONObject(it.toJson())) }
            return Intent(context, RestoreActivity::class.java)
                .putExtra(EXTRA_COPIES, array.toString())
        }

        fun intentForCopy(context: android.content.Context, copy: ContactsCopy): Intent =
            Intent(context, RestoreActivity::class.java).putExtra(EXTRA_COPY, copy.toJson())

        fun intentForRunning(context: android.content.Context): Intent =
            Intent(context, RestoreActivity::class.java)
                .putExtra(EXTRA_RUNNING, true)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
