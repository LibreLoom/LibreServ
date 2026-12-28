package net.plainskill.luna

import android.app.Activity
import android.content.Intent

/**
 * Returns to the sign-in screen when Luna rejected the saved credential. The
 * Activity finishes so the sign-in screen owns the "Reconnect" action.
 */
internal fun Activity.returnToSignInOnAuthError(error: Exception): Boolean {
    if (error !is LunaApi.ApiException || !error.unauthorized) return false
    BackupPrefs.signOutForReconnect(applicationContext)
    startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
    finish()
    return true
}
