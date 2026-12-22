package com.baseapp.android.view.blank

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// One Bit: black, bone, lime (the blank pack owns its palette, as on web).
private val Ground = Color(0xFF0A0A09)
private val Bone = Color(0xFFECE8DB)
private val Lime = Color(0xFFC6F432)

/**
 * Home surface for the `blank` (no template) pack — the native twin of
 * `web/app/src/View/Blank/BlankPage.tsx`: the app's name, that it is live,
 * and what to do next. Client-only packs never deploy a backend, so this
 * view uses no stores, components, or network. The sparkle and "Chat with
 * the agent to start creating" it showed until December 2026 read to
 * people as a broken app.
 */
@Composable
fun BlankLandingView() {
    val context = LocalContext.current
    val appName = context.applicationInfo.loadLabel(context.packageManager).toString().ifBlank { "Your app" }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Ground)
            .padding(horizontal = 24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = appName,
                    color = Bone,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 32.sp,
                )
                Box(
                    modifier = Modifier
                        .size(width = 14.dp, height = 28.dp)
                        .background(Lime),
                )
            }
            Text(
                text = "Live on Spaceboy. Tell your agent what to build.",
                color = Bone,
                fontFamily = FontFamily.Monospace,
                fontSize = 16.sp,
            )
        }
    }
}
