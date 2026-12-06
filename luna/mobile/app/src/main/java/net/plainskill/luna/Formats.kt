package net.plainskill.luna

import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.roundToLong

/** Dates and sizes the way the pages write them. Copy, not data. */
object Formats {
    /** `24 MB`, `412 KB`, `1.2 GB`. */
    fun size(bytes: Long): String {
        if (bytes < 1024) return "$bytes B"
        val units = listOf("KB", "MB", "GB", "TB")
        var value = bytes.toDouble()
        var unit = -1
        while (value >= 1024 && unit < units.lastIndex) {
            value /= 1024
            unit++
        }
        if (unit < 0) return "$bytes B"
        val text = if (value >= 10 || value % 1.0 < 0.05) {
            value.roundToLong().toString()
        } else {
            String.format(Locale.getDefault(), "%.1f", value)
        }
        return "$text ${units[unit]}"
    }

    /** `1 December, 09:14`, for a copy's export date. */
    fun copyDate(epochSeconds: Long): String {
        val date = Date(epochSeconds * 1000)
        val thisYear = Calendar.getInstance().get(Calendar.YEAR)
        val year = Calendar.getInstance().apply { time = date }.get(Calendar.YEAR)
        val pattern = if (year == thisYear) "d MMMM, HH:mm" else "d MMMM yyyy, HH:mm"
        return SimpleDateFormat(pattern, Locale.getDefault()).format(date)
    }

    /** `today, 09:14`, `yesterday, 18:02`, or `3 March, 18:02`. */
    fun relative(epochMillis: Long): String {
        if (epochMillis <= 0L) return ""
        val date = Date(epochMillis)
        val now = Calendar.getInstance()
        val then = Calendar.getInstance().apply { time = date }
        val sameDay = now.get(Calendar.YEAR) == then.get(Calendar.YEAR) &&
            now.get(Calendar.DAY_OF_YEAR) == then.get(Calendar.DAY_OF_YEAR)
        val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
        val wasYesterday = yesterday.get(Calendar.YEAR) == then.get(Calendar.YEAR) &&
            yesterday.get(Calendar.DAY_OF_YEAR) == then.get(Calendar.DAY_OF_YEAR)
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(date)
        return when {
            sameDay -> "today, $time"
            wasYesterday -> "yesterday, $time"
            now.get(Calendar.YEAR) == then.get(Calendar.YEAR) ->
                SimpleDateFormat("d MMMM, HH:mm", Locale.getDefault()).format(date)
            else -> SimpleDateFormat("d MMMM yyyy, HH:mm", Locale.getDefault()).format(date)
        }
    }

    /** `412 contacts` / `1 contact`, for lines that carry the count. */
    fun contacts(count: Int): String =
        if (count == 1) "1 contact" else "$count contacts"

    /** `412 contacts - 24 MB`; a bare vCard shows just the count. */
    fun copyLine(count: Int?, bytes: Long): String {
        val countText = count?.let { contacts(it) }
        return when {
            countText != null && bytes > 0 -> "$countText - ${size(bytes)}"
            countText != null -> countText
            bytes > 0 -> size(bytes)
            else -> ""
        }
    }
}
