package net.plainskill.luna

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.widget.SwitchCompat
import androidx.fragment.app.Fragment
import com.google.android.material.button.MaterialButton
import com.google.android.material.progressindicator.LinearProgressIndicator
import kotlin.concurrent.thread

/**
 * The Media backup page: the phone's photo and video count, the live backup
 * state, Back up now, and the few switches people reach for. It re-reads the
 * state once a second, so the last-backup time moves while a backup runs.
 */
class MediaFragment : Fragment() {

    private val handler = Handler(Looper.getMainLooper())
    private var ticks = 0
    private var switchBinding = false
    private var countLoading = false
    private var mediaCount = -1

    private val tick = object : Runnable {
        override fun run() {
            bind()
            ticks++
            if (ticks % 10 == 0) refreshCount()
            handler.postDelayed(this, 1000)
        }
    }

    // Android 14+ hands over only the picked photos until the person allows all.
    private val requestAccess =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            refreshCount()
            bind()
        }

    private val openSetup =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { refresh() }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_media, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        view.findViewById<MaterialButton>(R.id.backupNow).setOnClickListener { backupNow() }
        view.findViewById<MaterialButton>(R.id.mediaSetup).setOnClickListener { button ->
            Haptics.tap(button)
            openSetup.launch(SetupActivity.intent(requireActivity(), SetupActivity.Mode.MEDIA_ONLY))
        }
        view.findViewById<SwitchCompat>(R.id.backupSwitch).setOnCheckedChangeListener { button, isChecked ->
            if (switchBinding) return@setOnCheckedChangeListener
            Haptics.tap(button)
            val ctx = requireContext()
            BackupPrefs.setEnabled(ctx, BackupFeature.MEDIA, isChecked)
            WorkScheduler.sync(ctx)
            bind()
        }
        view.findViewById<MaterialButton>(R.id.photoAccessAllow).setOnClickListener { button ->
            Haptics.tap(button)
            requestAccess.launch(BackupConfig.photoPermissions())
        }
        view.findViewById<MaterialButton>(R.id.mediaAllow).setOnClickListener { button ->
            Haptics.tap(button)
            requestAccess.launch(BackupConfig.mediaPermissionsToAsk(requireContext()))
        }
        view.findViewById<MaterialButton>(R.id.backgroundNoticeOpen).setOnClickListener { link ->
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

    override fun onHiddenChanged(hidden: Boolean) {
        super.onHiddenChanged(hidden)
        if (!hidden) refresh()
    }

    private fun refresh() {
        refreshCount()
        bind()
    }

    private fun refreshCount() {
        val ctx = context?.applicationContext ?: return
        if (!BackupConfig.hasPhotoAccess(ctx) || countLoading) {
            if (!BackupConfig.hasPhotoAccess(ctx)) {
                mediaCount = -1
                bind()
            }
            return
        }
        countLoading = true
        thread {
            val count = runCatching { countMedia(ctx) }.getOrDefault(-1)
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                countLoading = false
                mediaCount = count
                bind()
            }
        }
    }

    /** How many photos and videos Android lets Luna see right now. */
    private fun countMedia(ctx: Context): Int {
        fun count(uri: Uri): Int =
            ctx.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)
                ?.use { it.count }
                ?: 0
        return count(MediaStore.Images.Media.EXTERNAL_CONTENT_URI) +
            count(MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
    }

    private fun bind() {
        val view = view ?: return
        val ctx = context ?: return
        val snap = BackupProgress.snapshot(BackupFeature.MEDIA)
        val configured = BackupPrefs.configured(ctx, BackupFeature.MEDIA)
        val enabled = BackupPrefs.enabled(ctx, BackupFeature.MEDIA)
        val hasAccess = BackupConfig.hasPhotoAccess(ctx)
        val knownCount = if (hasAccess) mediaCount else -1
        val zero = hasAccess && knownCount == 0

        val countBlock = view.findViewById<View>(R.id.mediaCountBlock)
        val showCount = hasAccess && knownCount > 0
        countBlock.visibility = if (showCount) View.VISIBLE else View.GONE
        if (showCount) {
            view.findViewById<TextView>(R.id.mediaCount).text = knownCount.toString()
            view.findViewById<TextView>(R.id.mediaCountLabel).setText(
                if (knownCount == 1) R.string.media_count_label_one else R.string.media_count_label,
            )
        }

        val state = view.findViewById<TextView>(R.id.statusHeading)
        val detail = view.findViewById<TextView>(R.id.statusDetail)
        when {
            zero -> {
                state.setText(R.string.media_state_none)
                detail.setText(R.string.media_state_detail_none)
            }
            !configured -> {
                state.setText(R.string.media_state_not_set_up)
                detail.setText(R.string.media_state_detail_not_set_up)
            }
            !hasAccess -> {
                state.setText(R.string.media_state_denied)
                detail.setText(R.string.media_state_detail_denied)
            }
            snap.running -> {
                state.setText(R.string.media_state_running)
                detail.text = snap.detail.ifBlank { getString(R.string.media_running_detail) }
            }
            snap.lastError.isNotBlank() -> {
                state.setText(R.string.media_state_failed)
                detail.text = snap.lastError
            }
            // A saved destination is not a backup. Until a run starts, say so
            // instead of claiming everything is up to date.
            BackupPrefs.lastBackupAt(ctx, BackupFeature.MEDIA) == 0L && snap.updatedAtMs == 0L -> {
                state.setText(R.string.media_state_not_set_up)
                detail.setText(R.string.media_state_detail_not_set_up)
            }
            !enabled -> {
                state.setText(R.string.media_state_off)
                detail.text = lastBackupDetail(ctx)
            }
            else -> {
                state.setText(R.string.media_state_idle)
                detail.text = lastBackupDetail(ctx)
            }
        }
        detail.visibility = if (detail.text.isBlank()) View.GONE else View.VISIBLE
        view.findViewById<LinearProgressIndicator>(R.id.statusProgress).visibility =
            if (configured && hasAccess && snap.running) View.VISIBLE else View.GONE

        // The permission card owns the only action while Android hides the library.
        view.findViewById<View>(R.id.mediaPermissionCard).visibility =
            if (configured && !hasAccess) View.VISIBLE else View.GONE
        view.findViewById<MaterialButton>(R.id.backupNow).apply {
            visibility = if (configured && hasAccess && !zero) View.VISIBLE else View.GONE
            isEnabled = !snap.running
        }
        view.findViewById<View>(R.id.mediaSetup).visibility =
            if (configured) View.GONE else View.VISIBLE

        val toggle = view.findViewById<SwitchCompat>(R.id.backupSwitch)
        if (toggle.isChecked != enabled) {
            switchBinding = true
            toggle.isChecked = enabled
            switchBinding = false
        }
        view.findViewById<View>(R.id.controlsCard).visibility =
            if (configured && hasAccess) View.VISIBLE else View.GONE

        view.findViewById<View>(R.id.photoAccessCard).visibility =
            if (configured && hasAccess && BackupConfig.hasSelectedPhotosOnly(ctx)) View.VISIBLE else View.GONE

        val target = BackupPrefs.target(ctx, BackupFeature.MEDIA)
        if (target != null) {
            val folder = target.folder.ifEmpty { getString(R.string.drive_root) }
            view.findViewById<TextView>(R.id.mediaDestination).text =
                getString(R.string.media_saved_to, folder)
        }

        view.findViewById<View>(R.id.backgroundNotice).visibility =
            if (configured && hasAccess && !BackgroundAccess.isUnrestricted(ctx)) View.VISIBLE else View.GONE
    }

    private fun lastBackupDetail(ctx: Context): String {
        val at = BackupPrefs.lastBackupAt(ctx, BackupFeature.MEDIA)
        return if (at > 0L) {
            getString(R.string.media_last_backup_fmt, Formats.relative(at))
        } else {
            getString(R.string.media_last_backup_none)
        }
    }

    private fun backupNow() {
        val button = view?.findViewById<MaterialButton>(R.id.backupNow) ?: return
        Haptics.tap(button)
        button.isEnabled = false
        BackupProgress.set(true, getString(R.string.checking_folder))
        bind()
        val ctx = requireContext().applicationContext
        thread {
            val result = BackupConfig.testForBackupNow(ctx, BackupFeature.MEDIA)
            if (!isAdded) return@thread
            requireActivity().runOnUiThread {
                if (!isAdded) return@runOnUiThread
                if (!result.ok) {
                    if (!BackupPrefs.signedIn(ctx)) {
                        BackupPrefs.signOutForReconnect(ctx)
                        startActivity(Intent(requireActivity(), LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
                        requireActivity().finish()
                        return@runOnUiThread
                    }
                    BackupProgress.fail(result.message)
                    bind()
                    return@runOnUiThread
                }
                WorkScheduler.runSoon(ctx, BackupFeature.MEDIA)
                bind()
            }
        }
    }
}
