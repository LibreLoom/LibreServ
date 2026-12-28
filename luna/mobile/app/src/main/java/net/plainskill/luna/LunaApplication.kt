package net.plainskill.luna

import android.app.Application

class LunaApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        LunaApi.sessionNonce = { BackupPrefs.sessionNonce(this) }
        LunaApi.activeToken = { BackupPrefs.token(this) }
        // Every authenticated response that carries X-Luna-Token-Rotation
        // updates the saved credential, whichever screen or worker made it.
        // A response from an ended session is ignored.
        LunaApi.onTokenRotated = { token, nonce ->
            BackupPrefs.saveRotatedToken(this, token, expectedNonce = nonce)
        }
        LunaApi.onReconnectNeeded = { nonce ->
            BackupPrefs.signOutForReconnect(this, nonce)
        }
    }
}
