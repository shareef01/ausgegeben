package com.aus.ausgegeben.notification

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.aus.ausgegeben.data.PreferenceManager
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import javax.inject.Inject

@AndroidEntryPoint
class BootReceiver : BroadcastReceiver() {
    @Inject lateinit var preferenceManager: PreferenceManager

    override fun onReceive(context: Context, intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_TIMEZONE_CHANGED -> Unit
            else -> return
        }
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val prefs = if (::preferenceManager.isInitialized) {
                    preferenceManager
                } else {
                    PreferenceManager(context.applicationContext)
                }
                val enabled = prefs.dailyReminderFlow.first()
                if (enabled) {
                    val (hour, minute) = prefs.reminderTime()
                    ReminderScheduler.scheduleNext(context.applicationContext, hour, minute)
                } else {
                    ReminderScheduler.cancel(context.applicationContext)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (e: Exception) {
                Log.w("BootReceiver", "Failed to reschedule daily reminder on ${intent.action}", e)
            } finally {
                pending.finish()
            }
        }
    }
}
