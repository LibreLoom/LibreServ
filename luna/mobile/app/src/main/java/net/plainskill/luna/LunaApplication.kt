package net.plainskill.luna

import android.app.Application

class LunaApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // Every authenticated response that carries X-Luna-Token-Rotation
        // updates the saved credential, whichever screen or worker made it.
        LunaApi.onTokenRotated = { token ->
            BackupPrefs.updateToken(this, token)
            BackupPrefs.markTokenRotated(this)
        }
        LunaApi.onReconnectNeeded = {
            BackupPrefs.signOutForReconnect(this)
        }
    }
}
