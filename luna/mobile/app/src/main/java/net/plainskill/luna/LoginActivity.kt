package net.plainskill.luna

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.android.material.button.MaterialButton
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import kotlin.concurrent.thread

class LoginActivity : AppCompatActivity() {

    companion object {
        /** A pairing code can also arrive as an intent extra (used by
         *  scripts/dev.sh so the secret never lands in a loggable URI). */
        const val EXTRA_PAIR_TOKEN = "net.plainskill.luna.extra.PAIR_TOKEN"
    }

    private lateinit var baseUrl: EditText
    private lateinit var codeField: EditText
    private lateinit var status: TextView
    private lateinit var signIn: MaterialButton
    private lateinit var scanQr: MaterialButton
    private lateinit var reconnect: MaterialButton
    private lateinit var advancedButton: MaterialButton
    private lateinit var advancedFields: LinearLayout

    private val cameraPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) launchScanner()
        else status.text =
            "Luna needs the camera to scan the code. Allow the camera in this phone's Settings -> Apps -> Luna -> Permissions, or use Advanced to type the address and code."
    }

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents ?: return@registerForActivityResult
        val pairing = PairingQr.decode(raw)
        if (pairing != null) {
            // A QR carries the same untrusted luna://pair payload as a link, so
            // it must pass the same confirmation before anything is saved.
            offerPairing(pairing, fromQr = true)
        } else {
            status.text =
                "That QR code is not a Luna sign-in code. In Luna, open Settings -> Devices and tap Show a code to scan with the Luna app."
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BackupPrefs.signedIn(this) && intent?.data == null) {
            startActivity(Intent(this, if (BackupPrefs.setupComplete(this)) ShellActivity::class.java else SetupActivity::class.java))
            finish()
            return
        }
        setContentView(R.layout.activity_login)
        BackupNotifications.ensureChannels(this)

        baseUrl = findViewById(R.id.baseUrl)
        codeField = findViewById(R.id.codeField)
        status = findViewById(R.id.loginStatus)
        signIn = findViewById(R.id.logInButton)
        scanQr = findViewById(R.id.scanQrButton)
        reconnect = findViewById(R.id.reconnectButton)
        advancedButton = findViewById(R.id.advancedButton)
        advancedFields = findViewById(R.id.advancedFields)

        // Prefill only a previously saved address — never a hardcoded default.
        if (baseUrl.text.isNullOrBlank()) {
            BackupPrefs.baseUrl(this)?.let { baseUrl.setText(it) }
        }

        if (BackupPrefs.needsReconnect(this)) {
            status.setText(R.string.login_reuse)
            scanQr.visibility = View.GONE
            reconnect.visibility = View.VISIBLE
        } else {
            reconnect.visibility = View.GONE
        }

        applyPairing(intent)
        scanQr.setOnClickListener { requestCameraAndScan() }
        reconnect.setOnClickListener { requestCameraAndScan() }
        advancedButton.setOnClickListener { toggleAdvanced() }
        signIn.setOnClickListener { attemptLogIn() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyPairing(intent)
    }

    private fun toggleAdvanced() {
        advancedFields.visibility =
            if (advancedFields.visibility == View.VISIBLE) View.GONE else View.VISIBLE
    }

    private fun applyPairing(intent: Intent?) {
        if (intent == null) return
        var data = intent.data?.toString()
        // The code can arrive as an intent extra instead of the URI, so dev
        // tooling doesn't put it where logcat would print it.
        val extraCode = intent.getStringExtra(EXTRA_PAIR_TOKEN)
        if (data != null && !extraCode.isNullOrBlank() &&
            data.lowercase().startsWith("luna://pair") && !data.contains("token=")
        ) {
            data = "$data&token=" +
                URLEncoder.encode(extraCode, StandardCharsets.UTF_8.name())
        }
        val pairing = data?.let { PairingQr.decode(it) } ?: return
        offerPairing(pairing, fromQr = false)
    }

    /**
     * A scanned QR code or a `luna://pair` link can come from anything, so it
     * must never fill this phone's sign-in fields or sign in without the person
     * saying yes. While signed in it must not silently re-point this phone (and
     * its backups) at another Luna. Same Luna -> nothing to do; different Luna
     * -> ask about switching; signed out -> ask before signing in, naming the
     * new address.
     */
    private fun offerPairing(pairing: Pairing, fromQr: Boolean) {
        val current = BackupPrefs.baseUrl(this)
        when (PairingDecision.choose(BackupPrefs.signedIn(this), current, pairing)) {
            PairingChoice.ALREADY_CONNECTED ->
                status.text = "This phone is already connected to that Luna."

            PairingChoice.CONFIRM_SWITCH -> AlertDialog.Builder(this)
                .setTitle("Connect to a different Luna?")
                .setMessage(
                    "This phone is connected to ${urlLabel(current)}. " +
                        "Switch to ${urlLabel(pairing.url)}? " +
                        "Photos will back up to the new Luna."
                )
                .setPositiveButton("Switch") { _, _ -> connectPairing(pairing) }
                .setNegativeButton("Cancel", null)
                .show()

            PairingChoice.CONFIRM_CONNECT -> {
                val source = if (fromQr) "this QR code" else "this code"
                AlertDialog.Builder(this)
                    .setTitle("Connect to this Luna?")
                    .setMessage(
                        "Sign in to ${urlLabel(pairing.url)}? " +
                            "Only connect if you trust where $source came from."
                    )
                    .setPositiveButton("Connect") { _, _ -> connectPairing(pairing) }
                    .setNegativeButton("Cancel", null)
                    .show()
            }
        }
    }

    /** The address as a person sees it: host, plus port when non-default. */
    private fun urlLabel(url: String?): String {
        if (url.isNullOrBlank()) return "another Luna"
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return url
        val host = uri.host ?: return url
        return if (uri.port > 0) "$host:${uri.port}" else host
    }

    private fun connectPairing(pairing: Pairing) {
        baseUrl.setText(pairing.url)
        codeField.setText(pairing.code)
        redeemAndSignIn(pairing.url, pairing.code)
    }

    private fun requestCameraAndScan() {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) launchScanner()
        else cameraPermission.launch(Manifest.permission.CAMERA)
    }

    private fun launchScanner() {
        val options = ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt("Point the camera at the code shown on Luna.")
            .setBeepEnabled(false)
            .setOrientationLocked(false)
            .setCaptureActivity(PortraitCaptureActivity::class.java)
            .setBarcodeImageEnabled(false)
        qrLauncher.launch(options)
    }

    private fun attemptLogIn() {
        val typed = baseUrl.text.toString()
        val url = LunaUrl.normalize(typed)
        if (url == null) {
            status.text = if (typed.isBlank()) LunaUrl.emptyAddressMessage() else LunaUrl.badAddressMessage()
            return
        }
        if (url != typed.trim()) {
            baseUrl.setText(url)
        }
        val code = codeField.text.toString().trim()
        if (code.isEmpty()) {
            status.setText(R.string.code_empty)
            return
        }
        redeemAndSignIn(url, code)
    }

    private fun redeemAndSignIn(url: String, code: String) {
        setBusy(true)
        status.setText(R.string.connecting)
        val app = applicationContext
        thread {
            try {
                LunaApi.requireCompatible(url)
                val result = LunaApi.redeemCode(url, code)
                BackupPrefs.saveSession(
                    app, url, result.token, result.user.username,
                    displayName = result.user.displayName,
                )
                WorkScheduler.scheduleRotate(app)
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    startActivity(Intent(this, if (BackupPrefs.setupComplete(this)) ShellActivity::class.java else SetupActivity::class.java))
                    finish()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    setBusy(false)
                    status.text = LunaApi.describeError(e)
                }
            }
        }
    }

    private fun setBusy(busy: Boolean) {
        scanQr.isEnabled = !busy
        signIn.isEnabled = !busy
        reconnect.isEnabled = !busy
    }
}
