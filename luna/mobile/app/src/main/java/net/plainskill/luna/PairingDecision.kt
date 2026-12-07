package net.plainskill.luna

/** What a `luna://pair` link or scanned QR code should do on the sign-in screen. */
enum class PairingChoice {
    /** Signed in to this same Luna already: nothing to do. */
    ALREADY_CONNECTED,

    /** Signed in somewhere else: confirm the switch before re-pointing backups. */
    CONFIRM_SWITCH,

    /** Signed out: confirm before signing in with the address and access token. */
    CONFIRM_CONNECT,
}

/**
 * A scanned QR code or a `luna://pair` link can come from anything, so it never
 * fills the sign-in fields or signs in without the person saying yes. Signed
 * in, the same Luna is a no-op and a different one asks about switching (media
 * uploads move with the address). Signed out, every pairing asks before signing
 * in.
 */
object PairingDecision {
    fun choose(signedIn: Boolean, currentUrl: String?, pairing: Pairing): PairingChoice = when {
        !signedIn -> PairingChoice.CONFIRM_CONNECT
        currentUrl != null && currentUrl.equals(pairing.url, ignoreCase = true) ->
            PairingChoice.ALREADY_CONNECTED
        else -> PairingChoice.CONFIRM_SWITCH
    }
}
