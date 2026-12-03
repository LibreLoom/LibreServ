package net.plainskill.luna

/**
 * Live restore state, polled by the restore screen and mirrored in the
 * foreground notification. A process-wide [active] flag also tells the
 * contacts backup worker to stand down (BackupPrefs mirrors it for a crash).
 */
object ContactsRestoreProgress {
    data class State(
        val active: Boolean = false,
        val processed: Int = 0,
        val total: Int = 0,
        val added: Int = 0,
        val merged: Int = 0,
        val left: Int = 0,
        val result: RestoreResult? = null,
        val error: String? = null,
        val stopped: Boolean = false,
        val startedAt: Long = 0L,
    )

    @Volatile
    var state: State = State()
        private set

    @Volatile
    var active: Boolean = false
        private set

    fun start() {
        state = State(active = true, startedAt = System.currentTimeMillis())
        active = true
    }

    fun progress(processed: Int, total: Int, added: Int, merged: Int, left: Int) {
        state = state.copy(
            processed = processed,
            total = total,
            added = added,
            merged = merged,
            left = left,
        )
    }

    fun finish(result: RestoreResult) {
        state = state.copy(
            active = false,
            processed = result.processed,
            total = result.total,
            added = result.added,
            merged = result.merged,
            left = result.left,
            result = result,
            stopped = result.stopped,
        )
        active = false
    }

    fun fail(message: String) {
        state = state.copy(active = false, error = message)
        active = false
    }

    fun clear() {
        state = State()
        active = false
    }
}
