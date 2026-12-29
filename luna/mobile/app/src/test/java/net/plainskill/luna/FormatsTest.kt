package net.plainskill.luna

import org.junit.Assert.assertEquals
import org.junit.Test
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

class FormatsTest {
    @Test
    fun relativeIncludesTheYearForDatesOlderThanYesterday() {
        val earlierThisYear = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -3) }
        val lastYear = Calendar.getInstance().apply { add(Calendar.YEAR, -1) }
        val datePattern = SimpleDateFormat("d MMMM yyyy, HH:mm", Locale.getDefault())

        assertEquals(
            datePattern.format(earlierThisYear.time),
            Formats.relative(earlierThisYear.timeInMillis)
        )
        assertEquals(
            datePattern.format(lastYear.time),
            Formats.relative(lastYear.timeInMillis)
        )
    }

    @Test
    fun relativeKeepsTodayAndYesterdayWithoutADate() {
        val now = Calendar.getInstance()
        val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
        val timePattern = SimpleDateFormat("HH:mm", Locale.getDefault())

        assertEquals("today, ${timePattern.format(now.time)}", Formats.relative(now.timeInMillis))
        assertEquals(
            "yesterday, ${timePattern.format(yesterday.time)}",
            Formats.relative(yesterday.timeInMillis)
        )
    }
}
