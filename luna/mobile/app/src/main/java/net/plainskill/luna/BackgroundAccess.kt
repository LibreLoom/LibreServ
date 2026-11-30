package net.plainskill.luna

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

/**
 * Android's battery saver ("optimization") defers or kills background work.
 * Photo backup needs Luna set to Unrestricted / Don't optimize, or WorkManager
 * may not run for hours — or at all on some phones.
 */
object BackgroundAccess {
    fun isUnrestricted(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            ?: return true
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    /**
     * Opens the system prompt to leave Luna unrestricted. If that screen is
     * missing (some phones), opens the app's battery settings instead.
     */
    fun unrestrictedIntent(context: Context): Intent? {
        if (isUnrestricted(context)) return null
        val pkg = Uri.parse("package:${context.packageName}")
        return Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).setData(pkg)
    }

    /** Opens the prompt to leave Luna unrestricted. True when a screen opened. */
    fun requestUnrestricted(activity: Activity): Boolean {
        val prompt = unrestrictedIntent(activity)
        if (prompt != null) {
            try {
                activity.startActivity(prompt)
                return true
            } catch (_: ActivityNotFoundException) {
            } catch (_: SecurityException) {
            }
        }
        if (!isUnrestricted(activity)) {
            return openAppSettings(activity)
        }
        return false
    }

    /** Opens this app's settings, falling back to the battery list. True when a screen opened. */
    fun openAppSettings(context: Context): Boolean {
        val pkg = Uri.parse("package:${context.packageName}")
        val app = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(pkg)
        try {
            context.startActivity(app)
            return true
        } catch (_: ActivityNotFoundException) {
        }
        try {
            context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            return true
        } catch (_: ActivityNotFoundException) {
        }
        return false
    }
}
