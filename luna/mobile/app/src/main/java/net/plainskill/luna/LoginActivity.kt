package net.plainskill.luna

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import kotlin.concurrent.thread

class LoginActivity : AppCompatActivity() {

    companion object {
        /** Pairing token can also arrive as an intent extra (used by
         *  scripts/dev.sh so the secret never lands in a loggable URI). */
        const val EXTRA_PAIR_TOKEN = "net.plainskill.luna.extra.PAIR_TOKEN"
    }

    private lateinit var baseUrl: EditText
    private lateinit var token: EditText
    private lateinit var status: TextView
    private lateinit var signIn: Button
    private lateinit var scanQr: Button

    private val cameraPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) launchScanner()
        else status.text =
            "Luna needs the camera to scan the QR code. Paste the access token instead, or allow the camera in this phone's Settings -> Apps -> Luna -> Permissions."
    }

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents ?: return@registerForActivityResult
        val pairing = PairingQr.decode(raw)
        if (pairing != null) {
            // A QR carries the same untrusted luna://pair payload as a link, so
            // it must pass the same confirmation before anything is saved.
            offerPairing(pairing)
        } else {
            status.text =
                "That QR code is not a Luna sign-in code. In Luna, create an access token in Settings -> Security, then tap Show as QR code."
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
        token = findViewById(R.id.accessToken)
        status = findViewById(R.id.loginStatus)
        signIn = findViewById(R.id.signInButton)
        scanQr = findViewById(R.id.scanQrButton)

        // Prefill only a previously saved address — never a hardcoded default.
        if (baseUrl.text.isNullOrBlank()) {
            BackupPrefs.baseUrl(this)?.let { baseUrl.setText(it) }
        }

        applyPairing(intent)
        scanQr.setOnClickListener { requestCameraAndScan() }
        signIn.setOnClickListener { attemptSignIn() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyPairing(intent)
    }

    private fun applyPairing(intent: Intent?) {
        if (intent == null) return
        var data = intent.data?.toString()
        // The token can arrive as an intent extra instead of the URI, so dev
        // tooling doesn't put it where logcat would print it.
        val extraToken = intent.getStringExtra(EXTRA_PAIR_TOKEN)
        if (data != null && !extraToken.isNullOrBlank() &&
            data.lowercase().startsWith("luna://pair") && !data.contains("token=")
        ) {
            data = "$data&token=" +
                URLEncoder.encode(extraToken, StandardCharsets.UTF_8.name())
        }
        val pairing = data?.let { PairingQr.decode(it) } ?: return
        offerPairing(pairing)
    }

    /**
     * A scanned QR code or a `luna://pair` link can come from anything — it must
     * never fill this phone's sign-in fields without the person saying yes, and
     * while signed in it must not silently re-point this phone (and its photo
     * backups) at another Luna. Same Luna -> nothing to do; different Luna -> ask
     * about switching; signed out -> ask before filling, naming the new address.
     */
    private fun offerPairing(pairing: Pairing) {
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
                .setPositiveButton("Switch") { _, _ -> fillPairing(pairing) }
                .setNegativeButton("Cancel", null)
                .show()

            PairingChoice.CONFIRM_FILL -> AlertDialog.Builder(this)
                .setTitle("Connect to this Luna?")
                .setMessage(
                    "This link fills in the Luna address ${urlLabel(pairing.url)} " +
                        "and its access token. " +
                        "Only connect if you trust where the link came from."
                )
                .setPositiveButton("Connect") { _, _ -> fillPairing(pairing) }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    /** The address as a person sees it: host, plus port when non-default. */
    private fun urlLabel(url: String?): String {
        if (url.isNullOrBlank()) return "another Luna"
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return url
        val host = uri.host ?: return url
        return if (uri.port > 0) "$host:${uri.port}" else host
    }

    private fun fillPairing(pairing: Pairing) {
        baseUrl.setText(pairing.url)
        token.setText(pairing.token)
        // Rapid-dev: luna://pair from `make mobile-dev` auto-signs in on debug builds.
        if (BuildConfig.DEBUG) {
            status.text = "Signing in (dev)…"
            attemptSignIn()
        } else {
            status.text = "Address and access token filled in. Tap Sign in."
        }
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
            .setPrompt("Point the camera at the QR code from Luna -> Settings -> Security")
            .setBeepEnabled(false)
            .setOrientationLocked(false)
            .setCaptureActivity(PortraitCaptureActivity::class.java)
            .setBarcodeImageEnabled(false)
        qrLauncher.launch(options)
    }

    private fun attemptSignIn() {
        val typed = baseUrl.text.toString()
        val url = LunaUrl.normalize(typed)
        if (url == null) {
            status.text = if (typed.isBlank()) LunaUrl.emptyAddressMessage() else LunaUrl.badAddressMessage()
            return
        }
        if (url != typed.trim()) {
            baseUrl.setText(url)
        }
        val accessToken = token.text.toString().trim()
        if (accessToken.isEmpty()) {
            status.text = "Paste an access token from Luna -> Settings -> Security."
            return
        }
        signIn.isEnabled = false
        scanQr.isEnabled = false
        status.text = "Signing in…"
        thread {
            try {
                LunaApi.requireCompatible(url)
                val user = LunaApi.authMe(url, accessToken)
                BackupPrefs.saveSession(
                    this, url, accessToken, user.username,
                    displayName = user.displayName,
                )
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    startActivity(Intent(this, if (BackupPrefs.setupComplete(this)) ShellActivity::class.java else SetupActivity::class.java))
                    finish()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    status.text = LunaApi.describeError(e)
                    signIn.isEnabled = true
                    scanQr.isEnabled = true
                }
            }
        }
    }
}
