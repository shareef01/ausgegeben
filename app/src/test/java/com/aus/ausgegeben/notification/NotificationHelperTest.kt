package com.aus.ausgegeben.notification

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class NotificationHelperTest {
    @Test
    fun repeatedReminderUpdatesTheExistingNotificationWithoutAlertingAgain() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val manager = app.getSystemService(NotificationManager::class.java)
        NotificationHelper.showDailyReminder(app)
        NotificationHelper.showDailyReminder(app)
        val active = manager.activeNotifications.single()
        assertTrue(active.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals(NotificationHelper.CHANNEL_ID, active.notification.channelId)
    }
}
