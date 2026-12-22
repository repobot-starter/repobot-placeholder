package com.baseapp.android.push

/**
 * The device-token side of push notifications, apart from the rest of the
 * push kernel (PushComponent) so the FCM library is in the build only when
 * the project declares PUSH. `pushTokens(...)` is defined twice and the build
 * compiles one (app/build.gradle.kts): src/push/ answers FCM tokens;
 * src/pushOff/ answers null, and the Settings card hides itself.
 */
interface PushTokens {
    /** Readies the token provider so token rotation and delivery work from process start; false if it cannot. */
    fun initialize(): Boolean

    /** The device token to register as this user's push endpoint. */
    suspend fun fetchToken(): String
}
