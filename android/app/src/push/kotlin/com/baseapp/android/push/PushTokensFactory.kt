package com.baseapp.android.push

import android.content.Context
import com.baseapp.android.config.FcmConfig
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

/** FCM tokens when the build carries FCM config; null (push unavailable) when it does not. */
fun pushTokens(context: Context, fcm: FcmConfig?): PushTokens? =
    fcm?.let { FcmPushTokens(context.applicationContext, it) }

/**
 * FCM without the google-services plugin: the kernel cannot commit a tenant
 * google-services.json, so FirebaseApp is initialized programmatically from
 * the stamped FCM_* config values (AppConfig.fcm).
 */
private class FcmPushTokens(
    private val context: Context,
    private val fcm: FcmConfig,
) : PushTokens {

    /** Idempotent manual FirebaseApp init from the stamped FCM_* config. */
    override fun initialize(): Boolean {
        if (FirebaseApp.getApps(context).isNotEmpty()) {
            return true
        }
        return try {
            FirebaseApp.initializeApp(
                context,
                FirebaseOptions.Builder()
                    .setProjectId(fcm.projectId)
                    .setApplicationId(fcm.applicationId)
                    .setApiKey(fcm.apiKey)
                    .setGcmSenderId(fcm.senderId)
                    .build(),
            )
            true
        } catch (_: Exception) {
            false
        }
    }

    override suspend fun fetchToken(): String {
        check(initialize()) { "Firebase is not configured." }
        return suspendCancellableCoroutine { continuation ->
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!continuation.isActive) {
                    return@addOnCompleteListener
                }
                if (task.isSuccessful) {
                    continuation.resume(task.result)
                } else {
                    continuation.resumeWithException(
                        task.exception ?: IllegalStateException("FCM token fetch failed."),
                    )
                }
            }
        }
    }
}
