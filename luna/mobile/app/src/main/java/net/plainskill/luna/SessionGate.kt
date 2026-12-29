package net.plainskill.luna

import android.app.Activity
import android.content.Intent

/**
 * True only for a 401 that belongs to the session still signed in now. A late
 * rejection from an ended or replaced session must not clear the new one.
 */
internal fun isCurrentSessionRejection(error: Exception, currentNonce: String?): Boolean {
    if (error !is LunaApi.ApiException || !error.unauthorized) return false
    return !error.stale && currentNonce == error.sessionNonce
}

/**
 * Returns to the sign-in screen when Luna rejected the saved credential. The
 * Activity finishes so the sign-in screen owns the "Reconnect" action.
 */
internal fun Activity.returnToSignInOnAuthError(error: Exception): Boolean {
    if (error !is LunaApi.ApiException || !error.unauthorized) return false
    if (error.stale) return true
    val context = applicationContext
    val current = isCurrentSessionRejection(error, BackupPrefs.sessionNonce(context)) ||
        (!BackupPrefs.signedIn(context) && BackupPrefs.needsReconnect(context))
    if (!current) return true
    BackupPrefs.signOutForReconnect(context, error.sessionNonce)
    startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
    finish()
    return true
}
