package com.traedeck.android.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val TraeDeckColors = lightColorScheme(
    primary = Color(0xFF315C4D),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFD8EAE1),
    onPrimaryContainer = Color(0xFF10271F),
    secondary = Color(0xFF52645C),
    secondaryContainer = Color(0xFFE0E8E3),
    background = Color(0xFFF6F7F5),
    surface = Color(0xFFFCFDFC),
    surfaceVariant = Color(0xFFE9EEEA),
    error = Color(0xFFBA1A1A),
)

@Composable
fun TraeDeckTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = TraeDeckColors, content = content)
}
