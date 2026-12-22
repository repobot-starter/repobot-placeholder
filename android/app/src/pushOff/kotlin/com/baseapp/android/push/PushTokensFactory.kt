package com.baseapp.android.push

import android.content.Context
import com.baseapp.android.config.FcmConfig

/** This project does not declare PUSH: no token provider, so push is unavailable. */
@Suppress("UNUSED_PARAMETER")
fun pushTokens(context: Context, fcm: FcmConfig?): PushTokens? = null
