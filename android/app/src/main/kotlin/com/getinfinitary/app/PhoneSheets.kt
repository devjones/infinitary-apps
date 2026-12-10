package com.getinfinitary.app

import android.os.Build
import android.view.WindowManager
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.DialogWindowProvider

/**
 * A sheet, the fourth floating surface: Material 3's bottom sheet, which follows predictive back. Frosted, its window
 * blurs what lies behind it and its panel lets the blur through its tint; otherwise, and whenever Android turns window
 * blur off, it draws the solid panel. Escape from a keyboard closes it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhoneSheet(
    frosted: Boolean,
    onClose: () -> Unit,
    tall: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val palette = LocalPalette.current
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = tall)
    val focus = remember { FocusRequester() }
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = state,
        containerColor = if (frosted) palette.panel.copy(alpha = 0.78f) else palette.panel,
        contentColor = palette.text,
        scrimColor = palette.background.copy(alpha = if (frosted) 0.2f else 0.45f),
        modifier = Modifier.onPreviewKeyEvent { event ->
            if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { onClose(); true } else false
        }.focusRequester(focus).focusable(),
    ) {
        // The sheet's window takes the keys, but Compose hands a key only to a focused node: until something in the
        // sheet holds focus, Escape would reach no one, so the sheet itself takes focus when it opens.
        LaunchedEffect(focus) { focus.requestFocus() }
        SheetBlur(frosted)
        content()
    }
}

/** Blurs what lies behind the sheet's window, on Android 12 and later while the frost holds. */
@Composable
private fun SheetBlur(frosted: Boolean) {
    val window = (LocalView.current.parent as? DialogWindowProvider)?.window ?: return
    DisposableEffect(window, frosted) {
        if (frosted && Build.VERSION.SDK_INT >= 31) {
            window.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
            window.attributes = window.attributes.apply { blurBehindRadius = BLUR_BEHIND }
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
        }
        onDispose {}
    }
}

/** The blur behind a sheet, in pixels, about the frost's 24 dp on a phone's screen. */
private const val BLUR_BEHIND = 64
