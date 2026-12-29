package net.plainskill.luna

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionGateTest {
    private fun unauthorized(stale: Boolean = false, nonce: String? = "current") =
        LunaApi.ApiException(
            401,
            "This app needs to sign in again.",
            stale = stale,
            sessionNonce = nonce,
        )

    @Test
    fun onlyARejectionFromTheCurrentSessionReturnsToSignIn() {
        assertTrue(isCurrentSessionRejection(unauthorized(), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(nonce = "old"), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(stale = true), "current"))
        assertFalse(isCurrentSessionRejection(unauthorized(nonce = null), "current"))
        assertFalse(isCurrentSessionRejection(LunaApi.ApiException(403, "Not allowed."), "current"))
        assertFalse(isCurrentSessionRejection(java.io.IOException("offline"), "current"))
    }
}
