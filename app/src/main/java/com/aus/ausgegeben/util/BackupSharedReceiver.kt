package com.aus.ausgegeben.util

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.util.Log
import com.aus.ausgegeben.data.PreferenceManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * The share sheet calls this when the user picks where the backup goes. Opening the sheet is
 * not a backup: closing it again must not count as one (OPS-002).
 */
class BackupSharedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val uid = intent?.getStringExtra(EXTRA_UID) ?: return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                PreferenceManager(context.applicationContext).recordBackupExported(uid)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (e: Exception) {
                Log.w("BackupSharedReceiver", "Failed to remember the backup", e)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private const val EXTRA_UID = "uid"

        fun sender(context: Context, uid: String): IntentSender = PendingIntent.getBroadcast(
            context,
            0,
            Intent(context, BackupSharedReceiver::class.java).putExtra(EXTRA_UID, uid),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        ).intentSender
    }
}
