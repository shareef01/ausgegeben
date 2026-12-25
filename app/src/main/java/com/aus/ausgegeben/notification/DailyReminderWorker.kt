package com.aus.ausgegeben.notification

import android.content.Context
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.aus.ausgegeben.data.FirestoreClient
import com.aus.ausgegeben.data.FirestorePaths
import com.aus.ausgegeben.data.PreferenceManager
import com.aus.ausgegeben.data.auth.AuthRepository
import com.aus.ausgegeben.util.localDayStartMillis
import com.google.firebase.firestore.Source
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.CancellationException

@HiltWorker
class DailyReminderWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val preferenceManager: PreferenceManager,
    private val authRepository: AuthRepository,
    private val firestoreClient: FirestoreClient,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        return try {
            if (!NotificationHelper.canPostReminder(applicationContext) || !preferenceManager.isDailyReminderEnabled()) {
                return Result.success()
            }

            val uid = authRepository.currentUserId ?: return Result.success()
            val now = System.currentTimeMillis()
            val dayStart = localDayStartMillis(now)
            // Next local midnight, not +24h: the fall-back day is 25 hours long.
            val dayEnd = localDayStartMillis(now, plusDays = 1)
            // This is the one place that reads expenses without going through
            // AppRepository, so repository-level invariants do not reach it: legacy
            // soft-deleted rows have to be skipped here too, or one dated today makes
            // the reminder think something was logged and stay silent.
            //
            // Deliberately unlimited. `deleted` is absent on most rows so it cannot be
            // filtered server-side, and any limit() would have to be applied before
            // that client-side check — enough soft-deleted rows dated today would then
            // empty the page and fire a reminder at someone who did log. This reads one
            // day of transactions once a day, which is nothing against the 50k/day
            // Spark budget; sumMonthExpenses is the query that needed the aggregate,
            // because it runs on every save over a whole month.
            val loggedToday = firestoreClient.get().collection("users").document(uid)
                .collection(FirestorePaths.EXPENSES_COLLECTION)
                .whereGreaterThanOrEqualTo("dateMillis", dayStart)
                .whereLessThan("dateMillis", dayEnd)
                .get(Source.SERVER).await().documents
                .any { it.getBoolean("deleted") != true }

            // Account, clock and reminder settings can change while the server read is pending.
            val enabled = preferenceManager.isDailyReminderEnabled()
            val (hour, minute) = preferenceManager.reminderTime()
            if (!enabled || authRepository.currentUserId != uid) return Result.success()
            if (!loggedToday && localDayStartMillis(System.currentTimeMillis()) == dayStart) {
                NotificationHelper.showDailyReminder(applicationContext)
            }

            // Last, because re-anchoring replaces (and so cancels) this run.
            if (ReminderScheduler.millisFromNearestSlot(hour, minute) > ReminderScheduler.DRIFT_TOLERANCE_MS) {
                ReminderScheduler.reanchorAfterDrift(applicationContext, hour, minute)
            }

            // No chained self-rescheduling: ReminderScheduler enqueues periodic work, so
            // WorkManager owns the next run. Appending from in here is what grew the
            // unique-work chain without bound and let one failed node kill the whole chain;
            // the drift re-anchor above replaces the work instead.
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (e: Exception) {
            Log.w(TAG, "daily reminder failed (attempt $runAttemptCount)", e)
            if (runAttemptCount >= MAX_RETRY_ATTEMPTS) Result.failure() else Result.retry()
        }
    }

    companion object {
        private const val TAG = "DailyReminderWorker"
        private const val MAX_RETRY_ATTEMPTS = 3
    }
}
