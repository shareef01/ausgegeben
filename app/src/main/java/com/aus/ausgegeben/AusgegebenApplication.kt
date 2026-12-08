package com.aus.ausgegeben

import android.app.Application
import android.util.Log
import androidx.hilt.work.HiltWorkerFactory
import androidx.work.Configuration
import com.aus.ausgegeben.data.FirestoreClient
import com.aus.ausgegeben.data.TimeBoundAppCheckProvider
import com.google.firebase.FirebaseApp
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.PersistentCacheSettings
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

@HiltAndroidApp
class AusgegebenApplication : Application(), Configuration.Provider {
    @Inject lateinit var workerFactory: HiltWorkerFactory

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder()
            .setWorkerFactory(workerFactory)
            .build()

    override fun onCreate() {
        super.onCreate()
        if (FirebaseApp.getApps(this).isEmpty()) {
            FirebaseApp.initializeApp(this)
        }
        val emulatorsHooked = maybeUseFirebaseEmulators()
        if (!emulatorsHooked) {
            installAppCheck()
        }
        // Cache Firestore locally for offline use and faster reloads.
        // Cap offline cache (~100 MiB) so financial history cannot grow unbounded on disk.
        // The Firebase SDK does not offer app-level encryption of this cache; rely on
        // platform FBE + allowBackup=false. Sensitive prefs are sealed via PrefsCrypto.
        FirebaseFirestore.getInstance().firestoreSettings = FirebaseFirestoreSettings.Builder()
            .setLocalCacheSettings(
                PersistentCacheSettings.newBuilder()
                    .setSizeBytes(FirestoreClient.CACHE_SIZE_BYTES)
                    .build(),
            )
            .build()
    }

    /**
     * Debug-only: route Auth/Firestore at the host machine's local emulators
     * (firebase.emulator.json) when `adb shell setprop debug.ausgegeben.fb_emulators 1`
     * was set before launch. Lets automated tests exercise the full app without
     * touching the production project. Never active in release builds.
     */
    private fun maybeUseFirebaseEmulators(): Boolean {
        if (!BuildConfig.DEBUG) return false
        if (debugSystemProperty("debug.ausgegeben.fb_emulators") != "1") return false
        // Optional port overrides for hosts where another project's emulators already hold
        // 9099/8080 (docs/development.md); defaults match firebase.json.
        val authPort = debugSystemProperty("debug.ausgegeben.fb_auth_port").toIntOrNull() ?: 9099
        val firestorePort = debugSystemProperty("debug.ausgegeben.fb_firestore_port").toIntOrNull() ?: 8080
        return try {
            FirebaseAuth.getInstance().useEmulator(FirestoreClient.EMULATOR_HOST, authPort)
            FirebaseFirestore.getInstance().useEmulator(FirestoreClient.EMULATOR_HOST, firestorePort)
            FirestoreClient.emulatorFirestorePort = firestorePort
            Log.i(TAG, "Using local Firebase emulators (auth:$authPort, firestore:$firestorePort)")
            true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to hook Firebase emulators", e)
            false
        }
    }

    private fun debugSystemProperty(name: String): String = try {
        Class.forName("android.os.SystemProperties")
            .getMethod("get", String::class.java, String::class.java)
            .invoke(null, name, "") as String
    } catch (_: Exception) {
        ""
    }

    private fun installAppCheck() {
        val factory = resolveAppCheckFactory()
        if (factory == null) {
            Log.w(TAG, "App Check provider unavailable — continuing without it")
            return
        }
        try {
            FirebaseAppCheck.getInstance().installAppCheckProviderFactory(factory)
            if (BuildConfig.DEBUG) {
                // Warm + register: exchange creates/loads the persisted secret.
                FirebaseAppCheck.getInstance().getAppCheckToken(false)
                    .addOnSuccessListener {
                        Log.i(TAG, "App Check debug token ready")
                        maybeLogStoredAppCheckDebugSecret()
                    }
                    .addOnFailureListener { e ->
                        maybeLogStoredAppCheckDebugSecret()
                        Log.e(
                            TAG,
                            "App Check debug token exchange failed — register the secret above in Firebase Console",
                            e,
                        )
                    }
            }
        } catch (e: Exception) {
            // A provider failure must not crash launch during the monitoring phase.
            // Before Firestore enforcement, verify valid-request metrics for the GitHub-
            // signed APK, configure Play Integrity to allow unrecognized versions, and ship
            // a build with ausgegeben.appCheckEnforced=true; see FIREBASE_SETUP.md. Rules
            // remain the authorization boundary.
            Log.w(TAG, "App Check provider install failed — continuing without it", e)
        }
    }

    /**
     * Debug builds use the debug provider (token in logcat → Firebase Console).
     * Loaded via reflection so release compiles without the debug-only dependency.
     */
    private fun resolveAppCheckFactory(): AppCheckProviderFactory? {
        if (BuildConfig.DEBUG) {
            return try {
                val clazz = Class.forName("com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory")
                clazz.getMethod("getInstance").invoke(null) as AppCheckProviderFactory
            } catch (e: Exception) {
                Log.w(TAG, "Debug App Check provider unavailable; falling back to Play Integrity", e)
                playIntegrityFactory()
            }
        }
        return playIntegrityFactory()
    }

    /**
     * Play Integrity. While enforcement is off it is time-limited: Firebase holds every
     * request until a token arrives, and a phone with a stuck key-provisioning service took
     * ~10.7 s per attestation. Once `ausgegeben.appCheckEnforced` is set the limit is dropped,
     * because a request without a real token would then be rejected. See
     * [TimeBoundAppCheckProvider.factoryFor].
     */
    private fun playIntegrityFactory(): AppCheckProviderFactory =
        TimeBoundAppCheckProvider.factoryFor(
            PlayIntegrityAppCheckProviderFactory.getInstance(),
            enforced = BuildConfig.APP_CHECK_ENFORCED,
        )

    /**
     * Firebase only Log.d's the debug secret. Opt in via
     * `adb shell setprop debug.ausgegeben.log_appcheck_secret 1` so shared test
     * devices do not leak it to every logcat dump by default.
     */
    private fun maybeLogStoredAppCheckDebugSecret() {
        if (!BuildConfig.DEBUG) return
        val requested = try {
            val clazz = Class.forName("android.os.SystemProperties")
            clazz.getMethod("get", String::class.java, String::class.java)
                .invoke(null, "debug.ausgegeben.log_appcheck_secret", "") == "1"
        } catch (_: Exception) {
            false
        }
        if (!requested) return
        try {
            val dir = java.io.File(applicationInfo.dataDir, "shared_prefs")
            dir.listFiles()
                ?.filter { it.name.startsWith("com.google.firebase.appcheck.debug.store.") }
                ?.forEach { file ->
                    val match = Regex(
                        """com\.google\.firebase\.appcheck\.debug\.DEBUG_SECRET["']?\s*>\s*([^<]+)""",
                    ).find(file.readText())
                    val found = match?.groupValues?.getOrNull(1)?.trim()
                    if (!found.isNullOrBlank()) {
                        Log.i(TAG, "App Check debug secret (register in Console): $found")
                    }
                }
        } catch (e: Exception) {
            Log.w(TAG, "Could not read App Check debug secret", e)
        }
    }

    companion object {
        private const val TAG = "AusgegebenApp"
    }
}
