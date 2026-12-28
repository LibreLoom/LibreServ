package net.plainskill.luna

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import com.google.android.material.button.MaterialButton
import kotlin.concurrent.thread

/**
 * Settings answers where and how; the feature pages answer whether and now.
 * The two sections share the same rows in the same order, so changing the
 * contacts folder is a pattern, not a new screen.
 */
class SettingsFragment : Fragment() {

    private var pendingTarget: BackupFeature? = null
    private var switchBinding = false
    private var tested = HashSet<BackupFeature>()

    private val pickFolder = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val feature = pendingTarget ?: return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK) {
            pendingTarget = null
            return@registerForActivityResult
        }
        val data = result.data ?: return@registerForActivityResult
        val driveId = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_ID) ?: return@registerForActivityResult
        val driveLabel = data.getStringExtra(FolderPickerActivity.RESULT_DRIVE_LABEL).orEmpty()
        val folder = data.getStringExtra(FolderPickerActivity.RESULT_FOLDER).orEmpty()
        val isPrivate = data.getBooleanExtra(FolderPickerActivity.RESULT_PRIVATE, false)
        pendingTarget = null
        if (feature == BackupFeature.CONTACTS && !isPrivate) {
            confirmSharedFolder(feature, driveId, driveLabel, folder)
        } else {
            applyTarget(feature, driveId, driveLabel, folder, isPrivate)
        }
    }

    private val requestNotifications =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { bind() }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_settings, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        val ctx = requireContext()
        val mediaWifi = view.findViewById<SwitchCompat>(R.id.mediaWifi)
        val mediaCharging = view.findViewById<SwitchCompat>(R.id.mediaCharging)
        val contactsWifi = view.findViewById<SwitchCompat>(R.id.contactsWifi)
        val contactsCharging = view.findViewById<SwitchCompat>(R.id.contactsCharging)

        mediaWifi.setOnCheckedChangeListener { button, checked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            BackupPrefs.setRequireUnmetered(ctx, BackupFeature.MEDIA, checked)
            WorkScheduler.schedule(ctx, BackupFeature.MEDIA)
        }
        mediaCharging.setOnCheckedChangeListener { button, checked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            BackupPrefs.setRequireCharging(ctx, BackupFeature.MEDIA, checked)
            WorkScheduler.schedule(ctx, BackupFeature.MEDIA)
        }
        contactsWifi.setOnCheckedChangeListener { button, checked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            BackupPrefs.setRequireUnmetered(ctx, BackupFeature.CONTACTS, checked)
            WorkScheduler.schedule(ctx, BackupFeature.CONTACTS)
        }
        contactsCharging.setOnCheckedChangeListener { button, checked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            BackupPrefs.setRequireCharging(ctx, BackupFeature.CONTACTS, checked)
            WorkScheduler.schedule(ctx, BackupFeature.CONTACTS)
        }

        view.findViewById<MaterialButton>(R.id.chooseMediaFolder).setOnClickListener { button ->
            Haptics.tap(button)
            chooseFolder(BackupFeature.MEDIA)
        }
        view.findViewById<MaterialButton>(R.id.chooseContactsFolder).setOnClickListener { button ->
            Haptics.tap(button)
            chooseFolder(BackupFeature.CONTACTS)
        }
        view.findViewById<MaterialButton>(R.id.backgroundAllow).setOnClickListener { button ->
            Haptics.tap(button)
            BackgroundAccess.requestUnrestricted(requireActivity())
        }
        view.findViewById<MaterialButton>(R.id.notificationsAllow).setOnClickListener { button ->
            Haptics.tap(button)
            requestNotifications.launch(BackupConfig.notificationPermissions())
        }

        bind()
        if (savedInstanceState == null) {
            BackupFeature.values().forEach { testDestination(it) }
        }
    }

    override fun onResume() {
        super.onResume()
        bind()
    }

    /** Shell hides pages instead of pausing them, so refresh when shown again. */
    override fun onHiddenChanged(hidden: Boolean) {
        super.onHiddenChanged(hidden)
        if (!hidden) bind()
    }

    private fun chooseFolder(feature: BackupFeature) {
        pendingTarget = feature
        val target = BackupPrefs.target(requireContext(), feature)
        pickFolder.launch(
            FolderPickerActivity.intent(
                requireActivity(),
                pickDrive = true,
                driveId = target?.driveId,
                driveLabel = target?.driveLabel,
                startPath = target?.folder.orEmpty(),
            ),
        )
    }

    private fun confirmSharedFolder(feature: BackupFeature, driveId: String, driveLabel: String, folder: String) {
        AlertDialog.Builder(requireContext())
            .setMessage(R.string.setup_shared_folder_warning)
            .setNegativeButton(R.string.setup_choose_another) { _, _ ->
                chooseFolder(feature)
            }
            .setPositiveButton(R.string.use_this_folder) { _, _ ->
                applyTarget(feature, driveId, driveLabel, folder, isPrivate = false)
            }
            .show()
    }

    private fun applyTarget(
        feature: BackupFeature,
        driveId: String,
        driveLabel: String,
        folder: String,
        isPrivate: Boolean,
    ) {
        val ctx = requireContext()
        val enabled = if (BackupPrefs.configured(ctx, feature)) {
            BackupPrefs.enabled(ctx, feature)
        } else {
            true
        }
        BackupPrefs.setTarget(
            ctx,
            feature,
            BackupTarget(driveId, driveLabel, folder, isPrivate),
            enabled = enabled,
        )
        WorkScheduler.schedule(ctx, feature)
        bind()
        tested.remove(feature)
        testDestination(feature)
    }

    private fun bind() {
        val view = view ?: return
        val ctx = requireContext()
        val media = BackupPrefs.target(ctx, BackupFeature.MEDIA)
        val contacts = BackupPrefs.target(ctx, BackupFeature.CONTACTS)
        val unset = getString(R.string.settings_status_unset)

        view.findViewById<TextView>(R.id.mediaDriveValue).text =
            media?.driveLabel?.ifBlank { getString(R.string.drive_label) } ?: unset
        view.findViewById<TextView>(R.id.mediaFolderValue).text =
            media?.folder?.ifEmpty { getString(R.string.drive_root) } ?: unset
        view.findViewById<TextView>(R.id.contactsDriveValue).text =
            contacts?.driveLabel?.ifBlank { getString(R.string.drive_label) } ?: unset
        view.findViewById<TextView>(R.id.contactsFolderValue).text =
            contacts?.folder?.ifEmpty { getString(R.string.drive_root) } ?: unset

        val privacy = view.findViewById<TextView>(R.id.contactsFolderPrivacy)
        if (contacts == null) {
            privacy.visibility = View.GONE
        } else {
            privacy.visibility = View.VISIBLE
            privacy.setText(if (contacts.isPrivate) R.string.contacts_private else R.string.contacts_shared)
            privacy.setBackgroundResource(if (contacts.isPrivate) R.drawable.luna_chip_filled else R.drawable.luna_chip)
            privacy.setTextColor(
                ContextCompat.getColor(
                    ctx,
                    if (contacts.isPrivate) R.color.luna_page else R.color.luna_ink,
                ),
            )
        }

        bindChip(view.findViewById(R.id.mediaSectionChip), BackupFeature.MEDIA)
        bindChip(view.findViewById(R.id.contactsSectionChip), BackupFeature.CONTACTS)

        switchBinding = true
        view.findViewById<SwitchCompat>(R.id.mediaWifi).isChecked =
            BackupPrefs.requireUnmetered(ctx, BackupFeature.MEDIA)
        view.findViewById<SwitchCompat>(R.id.mediaCharging).isChecked =
            BackupPrefs.requireCharging(ctx, BackupFeature.MEDIA)
        view.findViewById<SwitchCompat>(R.id.contactsWifi).isChecked =
            BackupPrefs.requireUnmetered(ctx, BackupFeature.CONTACTS)
        view.findViewById<SwitchCompat>(R.id.contactsCharging).isChecked =
            BackupPrefs.requireCharging(ctx, BackupFeature.CONTACTS)
        switchBinding = false

        val backgroundAllowed = BackgroundAccess.isUnrestricted(ctx)
        view.findViewById<TextView>(R.id.backgroundValue).setText(
            if (backgroundAllowed) R.string.settings_allowed else R.string.settings_not_allowed,
        )
        view.findViewById<View>(R.id.backgroundAllow).visibility =
            if (backgroundAllowed) View.GONE else View.VISIBLE

        val notificationsAllowed = BackupConfig.notificationPermissions().isEmpty() ||
            ContextCompat.checkSelfPermission(
                ctx,
                BackupConfig.notificationPermissions().first(),
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        view.findViewById<TextView>(R.id.notificationsValue).setText(
            if (notificationsAllowed) R.string.settings_allowed else R.string.settings_not_allowed,
        )
        view.findViewById<View>(R.id.notificationsAllow).visibility =
            if (notificationsAllowed) View.GONE else View.VISIBLE
    }

    private fun bindChip(chip: TextView, feature: BackupFeature) {
        val ctx = requireContext()
        val configured = BackupPrefs.configured(ctx, feature)
        val enabled = BackupPrefs.enabled(ctx, feature)
        val filled = configured && enabled
        chip.text = getString(
            when {
                !configured -> R.string.settings_status_unset
                enabled -> R.string.settings_status_on
                else -> R.string.settings_status_off
            },
        )
        chip.setBackgroundResource(if (filled) R.drawable.luna_chip_filled else R.drawable.luna_chip)
        chip.setTextColor(
            ContextCompat.getColor(ctx, if (filled) R.color.luna_page else R.color.luna_ink),
        )
    }

    private fun testDestination(feature: BackupFeature) {
        val view = view ?: return
        val ctx = requireContext()
        if (!BackupPrefs.configured(ctx, feature)) return
        if (feature in tested) return
        tested.add(feature)
        val status = view.findViewById<TextView>(
            if (feature == BackupFeature.MEDIA) R.id.mediaStatus else R.id.contactsStatus,
        )
        status.text = getString(R.string.checking_folder)
        val app = ctx.applicationContext
        thread {
            val result = BackupConfig.testSaved(app, feature)
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                if (!result.ok && !BackupPrefs.signedIn(app)) {
                    BackupPrefs.signOutForReconnect(app)
                    startActivity(Intent(requireActivity(), LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
                    requireActivity().finish()
                    return@runOnUiThread
                }
                status.text = result.message
            }
        }
    }
}
