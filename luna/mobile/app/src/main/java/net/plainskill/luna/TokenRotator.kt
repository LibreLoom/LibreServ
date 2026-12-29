package net.plainskill.luna

import android.content.Context

/**
 * Keeps an issued device credential fresh: Luna rotates it on the first request
 * after 24 hours, and on an app-start request carrying `X-Luna-Rotate-Token: 1`
 * after the one-hour minimum spacing. App starts always send the request and
 * the server enforces the spacing; only the periodic 24-hour worker uses the
 * stored timestamp and backup state to skip a call locally.
 */
object TokenRotator {
    const val MIN_SPACING_MS = 60 * 60 * 1000L
    const val ROTATE_INTERVAL_MS = 24 * 60 * 60 * 1000L

    var clock: () -> Long = { System.currentTimeMillis() }

    /** Single round trip that asks Luna to rotate; returns the new credential, if issued. */
    var rotate: (String, String) -> String? = { url, token -> LunaApi.rotateToken(url, token) }

    enum class Outcome {
        ROTATED,
        NOT_SIGNED_IN,
        TOO_SOON,
        NOT_DUE,
        BUSY,
        REUSE,
        FAILED,
    }

    data class Result(val outcome: Outcome, val error: Exception? = null)

    fun rotateIfDue(context: Context, force: Boolean = false): Result {
        val baseUrl = BackupPrefs.baseUrl(context) ?: return Result(Outcome.NOT_SIGNED_IN)
        val token = BackupPrefs.token(context) ?: return Result(Outcome.NOT_SIGNED_IN)
        val nonce = BackupPrefs.sessionNonce(context)
        val last = BackupPrefs.tokenRotatedAt(context)
        val now = clock()
        val elapsed = now - last
        // The server enforces the one-hour spacing. App-start requests always
        // ask; only the periodic 24-hour worker uses local spacing and busy checks.
        if (!force) {
            if (BackupProgress.snapshot.running ||
                BackupProgress.snapshot(BackupFeature.CONTACTS).running ||
                BackupPrefs.contactsRestoring(context)
            ) {
                return Result(Outcome.BUSY)
            }
            if (elapsed < MIN_SPACING_MS) return Result(Outcome.TOO_SOON)
            if (elapsed < ROTATE_INTERVAL_MS) return Result(Outcome.NOT_DUE)
        }
        return try {
            val fresh = rotate(baseUrl, token)
            when {
                fresh.isNullOrBlank() -> Result(Outcome.NOT_DUE)
                BackupPrefs.saveRotatedToken(context, fresh, at = now, expectedNonce = nonce) ->
                    Result(Outcome.ROTATED)
                else -> Result(Outcome.NOT_SIGNED_IN)
            }
        } catch (_: LunaApi.StaleSessionException) {
            Result(Outcome.NOT_SIGNED_IN)
        } catch (e: LunaApi.ApiException) {
            if (e.stale) {
                Result(Outcome.NOT_SIGNED_IN)
            } else if (e.reuseDetected || e.unauthorized) {
                BackupPrefs.signOutForReconnect(context, nonce)
                Result(Outcome.REUSE, e)
            } else {
                Result(Outcome.FAILED, e)
            }
        } catch (e: Exception) {
            Result(Outcome.FAILED, e)
        }
    }
}
