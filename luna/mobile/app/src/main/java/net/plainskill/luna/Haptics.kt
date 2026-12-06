package net.plainskill.luna

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View

/**
 * One small haptic vocabulary for the whole app. `performHapticFeedback`
 * respects the phone's haptic setting; the API 30 constants fall back to a
 * long press on older releases.
 */
object Haptics {
    /** Choosing a copy, account, drive or folder. */
    fun select(view: View) = perform(view, HapticFeedbackConstants.CLOCK_TICK, HapticFeedbackConstants.VIRTUAL_KEY)

    /** A switch, a link that opens something, or starting a backup or restore. */
    fun tap(view: View) = perform(view, HapticFeedbackConstants.VIRTUAL_KEY, HapticFeedbackConstants.VIRTUAL_KEY)

    /** A restore or other task finished. */
    fun success(view: View) = perform(
        view,
        if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.LONG_PRESS,
        HapticFeedbackConstants.LONG_PRESS,
    )

    /** A failure, or a destructive stop prompt opening. */
    fun reject(view: View) = perform(
        view,
        if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS,
        HapticFeedbackConstants.LONG_PRESS,
    )

    private fun perform(view: View, constant: Int, fallback: Int) {
        if (!view.performHapticFeedback(constant) && fallback != constant) {
            view.performHapticFeedback(fallback)
        }
    }
}
