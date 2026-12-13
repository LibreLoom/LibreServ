package net.plainskill.luna

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.widget.SwitchCompat
import androidx.fragment.app.Fragment
import com.google.android.material.button.MaterialButton
import com.google.android.material.progressindicator.LinearProgressIndicator
import kotlin.concurrent.thread

/**
 * The Contacts backup page. Its hero is the phone's contact count and the
 * live backup state; below it are Back up now, the auto switch, the
 * destination line and the Restore card.
 */
class ContactsFragment : Fragment() {

    private enum class CopyState { UNKNOWN, LOADING, PRESENT, NO_COPY, UNREACHABLE }

    private val handler = Handler(Looper.getMainLooper())
    private var ticks = 0
    private var runningLastBind = false
    private var switchBinding = false
    private var countLoading = false
    private var copyLoading = false
    private var contactCount = -1
    private var copy: ContactsCopy? = null
    private var copyState = CopyState.UNKNOWN
    private var lastRestoreFirst: Boolean? = null

    private val tick = object : Runnable {
        override fun run() {
            bind()
            ticks++
            if (ticks % 10 == 0) refreshCount()
            handler.postDelayed(this, 1000)
        }
    }

    private val requestContacts =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            refreshCount()
            bind()
        }

    private val openSetup =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { refresh() }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_contacts, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        view.findViewById<MaterialButton>(R.id.contactsBackupNow).setOnClickListener { backupNow() }
        view.findViewById<SwitchCompat>(R.id.contactsAutoSwitch).setOnCheckedChangeListener { button, isChecked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            val ctx = requireContext()
            BackupPrefs.setEnabled(ctx, BackupFeature.CONTACTS, isChecked)
            WorkScheduler.schedule(ctx, BackupFeature.CONTACTS)
            bind()
        }
        view.findViewById<MaterialButton>(R.id.contactsAllow).setOnClickListener { button ->
            Haptics.tap(button)
            requestContacts.launch(BackupConfig.contactsPermissions())
        }
        view.findViewById<MaterialButton>(R.id.contactsSetup).setOnClickListener { button ->
            Haptics.tap(button)
            openContactsSetup()
        }
        view.findViewById<MaterialButton>(R.id.contactsSetupFilled).setOnClickListener { button ->
            Haptics.tap(button)
            openContactsSetup()
        }
        view.findViewById<MaterialButton>(R.id.contactsRestoreButton).setOnClickListener { button ->
            Haptics.tap(button)
            openRestore()
        }
        view.findViewById<MaterialButton>(R.id.contactsRestoreButtonFilled).setOnClickListener { button ->
            Haptics.tap(button)
            openRestore()
        }
        view.findViewById<MaterialButton>(R.id.contactsNoticeOpen).setOnClickListener { link ->
            Haptics.tap(link)
            (activity as? ShellActivity)?.openSettings()
        }
        bind()
    }

    override fun onResume() {
        super.onResume()
        refresh()
        handler.removeCallbacks(tick)
        handler.post(tick)
    }

    override fun onPause() {
        handler.removeCallbacks(tick)
        super.onPause()
    }

    /** Shell hides pages instead of pausing them; a folder may have changed. */
    override fun onHiddenChanged(hidden: Boolean) {
        super.onHiddenChanged(hidden)
        if (!hidden) refresh()
    }

    private fun refresh() {
        refreshCount()
        refreshCopy()
        bind()
    }

    private fun openContactsSetup() {
        openSetup.launch(SetupActivity.intent(requireActivity(), SetupActivity.Mode.CONTACTS_BACKUP))
    }

    private fun openRestore() {
        val ctx = requireContext()
        val found = copy
        val intent = if (BackupPrefs.configured(ctx, BackupFeature.CONTACTS) && found != null) {
            RestoreActivity.intentForCopy(ctx, found)
        } else {
            RestoreActivity.intentForFinding(ctx)
        }
        startActivity(intent)
    }

    private fun refreshCount() {
        val ctx = context?.applicationContext ?: return
        if (!BackupConfig.hasContactsAccess(ctx) || countLoading) {
            if (!BackupConfig.hasContactsAccess(ctx)) {
                contactCount = -1
                bind()
            }
            return
        }
        countLoading = true
        thread {
            val count = runCatching { ContactsVCard.countContacts(ctx) }.getOrDefault(-1)
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                countLoading = false
                contactCount = count
                bind()
            }
        }
    }

    private fun refreshCopy() {
        val ctx = context?.applicationContext ?: return
        val target = BackupPrefs.target(ctx, BackupFeature.CONTACTS)
        if (target == null) {
            copy = null
            copyState = CopyState.UNKNOWN
            return
        }
        if (copyLoading) return
        copyLoading = true
        copyState = CopyState.LOADING
        thread {
            var failed = false
            val found = try {
                ContactsFinder.inFolder(ctx, target.driveId, target.driveLabel, target.folder)
            } catch (_: Exception) {
                failed = true
                null
            }
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                copyLoading = false
                copy = found
                copyState = when {
                    found != null -> CopyState.PRESENT
                    failed -> CopyState.UNREACHABLE
                    else -> CopyState.NO_COPY
                }
                bind()
            }
        }
    }

    private fun bind() {
        val view = view ?: return
        val ctx = context ?: return
        val configured = BackupPrefs.configured(ctx, BackupFeature.CONTACTS)
        val hasAccess = BackupConfig.hasContactsAccess(ctx)
        val enabled = BackupPrefs.enabled(ctx, BackupFeature.CONTACTS)
        val snap = BackupProgress.snapshot(BackupFeature.CONTACTS)
        val target = BackupPrefs.target(ctx, BackupFeature.CONTACTS)
        val knownCount = if (hasAccess) contactCount else -1
        val zero = hasAccess && knownCount == 0
        val count = knownCount.coerceAtLeast(0)

        // Hero: the count above, then the state and its detail.
        val countView = view.findViewById<TextView>(R.id.contactCount)
        val countLabel = view.findViewById<TextView>(R.id.contactCountLabel)
        val showCount = hasAccess && knownCount > 0
        countView.visibility = if (showCount) View.VISIBLE else View.GONE
        countLabel.visibility = if (showCount) View.VISIBLE else View.GONE
        if (showCount) {
            countView.text = count.toString()
            countLabel.setText(
                if (count == 1) R.string.contacts_count_label_one else R.string.contacts_count_label,
            )
        }

        val state = view.findViewById<TextView>(R.id.contactsState)
        val detail = view.findViewById<TextView>(R.id.contactsDetail)
        when {
            zero -> {
                state.setText(R.string.contacts_state_none)
                detail.setText(R.string.contacts_state_detail_none)
            }
            !configured -> {
                state.setText(R.string.contacts_state_not_set_up)
                detail.setText(R.string.contacts_state_detail_not_set_up)
            }
            !hasAccess -> {
                state.setText(R.string.contacts_state_denied)
                detail.setText(R.string.contacts_state_detail_denied)
            }
            snap.running -> {
                state.setText(R.string.contacts_state_running)
                detail.setText(R.string.contacts_running_detail)
            }
            snap.lastError.isNotBlank() -> {
                state.setText(R.string.contacts_state_failed)
                detail.text = snap.lastError
            }
            !enabled -> {
                state.setText(R.string.contacts_state_off)
                detail.text = lastBackupDetail(ctx)
            }
            else -> {
                state.setText(R.string.contacts_state_idle)
                detail.text = lastBackupDetail(ctx)
            }
        }
        detail.visibility = if (detail.text.isBlank()) View.GONE else View.VISIBLE
        view.findViewById<LinearProgressIndicator>(R.id.contactsProgress).visibility =
            if (configured && hasAccess && snap.running) View.VISIBLE else View.GONE
        val wasRunning = runningLastBind
        runningLastBind = snap.running
        if (wasRunning && !snap.running) refreshCopy()

        // The permission card owns the only action when access is missing.
        view.findViewById<View>(R.id.contactsPermissionCard).visibility =
            if (configured && !hasAccess) View.VISIBLE else View.GONE
        view.findViewById<View>(R.id.contactsBackupNow).visibility =
            if (configured && hasAccess && !zero) View.VISIBLE else View.GONE
        view.findViewById<MaterialButton>(R.id.contactsBackupNow).isEnabled = !snap.running
        view.findViewById<View>(R.id.contactsBackgroundNotice).visibility =
            if (configured && hasAccess && !BackgroundAccess.isUnrestricted(ctx)) View.VISIBLE else View.GONE
        view.findViewById<View>(R.id.contactsControls).visibility =
            if (configured && hasAccess) View.VISIBLE else View.GONE

        val toggle = view.findViewById<SwitchCompat>(R.id.contactsAutoSwitch)
        if (toggle.isChecked != enabled) {
            switchBinding = true
            toggle.isChecked = enabled
            switchBinding = false
        }

        if (target != null) {
            val folder = target.folder.ifEmpty { getString(R.string.drive_root) }
            val privacy = if (target.isPrivate) getString(R.string.contacts_private) else getString(R.string.contacts_shared)
            view.findViewById<TextView>(R.id.contactsDestination).text =
                getString(R.string.contacts_saved_to, folder, privacy)
            view.findViewById<View>(R.id.contactsDestinationLock).visibility =
                if (target.isPrivate) View.VISIBLE else View.GONE
        }

        bindRestoreCard(configured, zero)
        // The permission card owns the only action until access is granted.
        view.findViewById<View>(R.id.contactsRestoreCard).visibility =
            if (configured && !hasAccess) View.GONE else View.VISIBLE
        bindBottomOrder(configured, zero)
    }

    private fun lastBackupDetail(ctx: android.content.Context): String {
        val at = BackupPrefs.lastBackupAt(ctx, BackupFeature.CONTACTS)
        return if (at > 0L) {
            getString(R.string.contacts_last_backup_fmt, Formats.relative(at))
        } else {
            getString(R.string.contacts_last_backup_none)
        }
    }

    private fun bindRestoreCard(configured: Boolean, zero: Boolean) {
        val view = view ?: return
        val card = view.findViewById<View>(R.id.contactsRestoreCard)
        val device = view.findViewById<TextView>(R.id.contactsRestoreDevice)
        val line = view.findViewById<TextView>(R.id.contactsRestoreLine)
        val body = view.findViewById<TextView>(R.id.contactsRestoreBody)
        val outlined = view.findViewById<MaterialButton>(R.id.contactsRestoreButton)
        val filled = view.findViewById<MaterialButton>(R.id.contactsRestoreButtonFilled)

        fun showButton(text: Int, visible: Boolean) {
            outlined.visibility = if (visible && !zero) View.VISIBLE else View.GONE
            filled.visibility = if (visible && zero) View.VISIBLE else View.GONE
            outlined.setText(text)
            filled.setText(text)
        }

        if (!configured) {
            device.visibility = View.GONE
            line.visibility = View.GONE
            body.visibility = View.VISIBLE
            body.setText(R.string.contacts_restore_body)
            showButton(R.string.contacts_restore_from_luna, visible = true)
            card.visibility = View.VISIBLE
            return
        }

        val found = copy
        when (copyState) {
            CopyState.PRESENT, CopyState.LOADING -> {
                if (found != null && found.sidecar != null) {
                    device.visibility = View.VISIBLE
                    device.text = "${found.device} - ${Formats.copyDate(found.whenAt)}"
                    val lineText = Formats.copyLine(found.contacts, found.bytes)
                    line.visibility = if (lineText.isBlank()) View.GONE else View.VISIBLE
                    line.text = lineText
                    body.visibility = View.GONE
                    showButton(R.string.contacts_restore, visible = true)
                } else {
                    // A bare vCard has no sidecar to describe it; the finder can
                    // still read the file and ask on the next screen.
                    device.visibility = View.GONE
                    line.visibility = View.GONE
                    body.visibility = View.VISIBLE
                    body.setText(R.string.contacts_restore_body)
                    showButton(R.string.contacts_restore, visible = true)
                }
            }
            CopyState.NO_COPY -> {
                device.visibility = View.GONE
                line.visibility = View.GONE
                body.visibility = View.VISIBLE
                body.setText(R.string.contacts_restore_no_copy)
                showButton(R.string.contacts_restore, visible = false)
            }
            CopyState.UNREACHABLE, CopyState.UNKNOWN -> {
                device.visibility = View.GONE
                line.visibility = View.GONE
                body.visibility = View.VISIBLE
                body.setText(R.string.contacts_restore_body)
                showButton(R.string.contacts_restore, visible = true)
            }
        }
        card.visibility = View.VISIBLE
    }

    /** The unconfigured page puts restore first only when the phone has no contacts. */
    private fun bindBottomOrder(configured: Boolean, zero: Boolean) {
        val view = view ?: return
        val restoreFirst = !configured && zero
        val setup = view.findViewById<View>(R.id.contactsSetup)
        val setupFilled = view.findViewById<View>(R.id.contactsSetupFilled)
        val restore = view.findViewById<View>(R.id.contactsRestoreCard)

        setup.visibility = if (!configured && !zero) View.VISIBLE else View.GONE
        setupFilled.visibility = if (!configured && zero) View.VISIBLE else View.GONE

        if (!configured && lastRestoreFirst != restoreFirst) {
            lastRestoreFirst = restoreFirst
            val page = view.findViewById<LinearLayout>(R.id.contactsPage)
            page.removeView(restore)
            page.removeView(setup)
            page.removeView(setupFilled)
            if (restoreFirst) {
                page.addView(restore)
                page.addView(setup)
                page.addView(setupFilled)
            } else {
                page.addView(setup)
                page.addView(setupFilled)
                page.addView(restore)
            }
        }
    }

    private fun backupNow() {
        val button = view?.findViewById<MaterialButton>(R.id.contactsBackupNow) ?: return
        Haptics.tap(button)
        button.isEnabled = false
        BackupProgress.set(BackupFeature.CONTACTS, true, getString(R.string.checking_folder))
        bind()
        val ctx = requireContext().applicationContext
        thread {
            val result = BackupConfig.testForBackupNow(ctx, BackupFeature.CONTACTS)
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                if (!result.ok) {
                    BackupProgress.fail(BackupFeature.CONTACTS, result.message)
                    bind()
                    return@runOnUiThread
                }
                WorkScheduler.runSoon(ctx, BackupFeature.CONTACTS)
                bind()
            }
        }
    }

}
