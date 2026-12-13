package net.plainskill.luna

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.widget.SwitchCompat
import androidx.fragment.app.Fragment
import com.google.android.material.button.MaterialButton
import java.text.DateFormat
import java.util.Date
import kotlin.concurrent.thread

/**
 * The Media backup page: what the backup is doing right now, Back up now, and
 * the few switches people reach for. It re-reads everything once a second, so
 * the last-backup time moves while a backup runs.
 */
class MediaFragment : Fragment() {

    private val handler = Handler(Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            bind()
            handler.postDelayed(this, 1000)
        }
    }
    private var switchBinding = false

    // Android 14+ hands over only the picked photos until the person allows all.
    private val requestAllPhotos =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { bind() }

    private val openSetup =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { bind() }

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
            requestAllPhotos.launch(BackupConfig.photoPermissions())
        }
        view.findViewById<MaterialButton>(R.id.backgroundNoticeOpen).setOnClickListener { link ->
            Haptics.tap(link)
            (activity as? ShellActivity)?.openSettings()
        }
        bind()
    }

    override fun onResume() {
        super.onResume()
        bind()
        handler.removeCallbacks(tick)
        handler.post(tick)
    }

    override fun onPause() {
        handler.removeCallbacks(tick)
        super.onPause()
    }

    override fun onHiddenChanged(hidden: Boolean) {
        super.onHiddenChanged(hidden)
        if (!hidden) bind()
    }

    private fun bind() {
        val view = view ?: return
        val ctx = context ?: return
        val snap = BackupProgress.snapshot(BackupFeature.MEDIA)
        val configured = BackupPrefs.configured(ctx, BackupFeature.MEDIA)
        val enabled = BackupPrefs.enabled(ctx, BackupFeature.MEDIA)

        view.findViewById<TextView>(R.id.statusHeading).text = if (!configured) {
            getString(R.string.media_state_not_set_up)
        } else {
            snap.heading
        }
        val detail = view.findViewById<TextView>(R.id.statusDetail)
        val detailText = when {
            !configured -> getString(R.string.media_state_detail_not_set_up)
            snap.running -> snap.detail
            snap.lastError.isNotBlank() -> ""
            !enabled -> getString(R.string.status_paused_hint)
            else -> getString(R.string.status_idle_hint)
        }
        detail.text = detailText
        detail.visibility = if (detailText.isBlank()) View.GONE else View.VISIBLE
        view.findViewById<ProgressBar>(R.id.statusSpinner).visibility =
            if (configured && snap.running) View.VISIBLE else View.GONE
        val error = view.findViewById<TextView>(R.id.statusError)
        if (configured && snap.lastError.isNotBlank()) {
            error.visibility = View.VISIBLE
            error.text = snap.lastError
        } else {
            error.visibility = View.GONE
        }
        view.findViewById<MaterialButton>(R.id.backupNow).apply {
            visibility = if (configured) View.VISIBLE else View.GONE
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
            if (configured) View.VISIBLE else View.GONE

        view.findViewById<View>(R.id.photoAccessCard).visibility =
            if (configured && BackupConfig.hasSelectedPhotosOnly(ctx)) View.VISIBLE else View.GONE

        val at = BackupPrefs.lastBackupAt(ctx, BackupFeature.MEDIA)
        view.findViewById<TextView>(R.id.lastUploadValue).text = if (at <= 0L) {
            getString(R.string.last_upload_none)
        } else {
            DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(at))
        }

        view.findViewById<View>(R.id.backgroundNotice).visibility =
            if (configured && !BackgroundAccess.isUnrestricted(ctx)) View.VISIBLE else View.GONE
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
