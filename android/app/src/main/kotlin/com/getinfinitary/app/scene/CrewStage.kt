package com.getinfinitary.app.scene

import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.getinfinitary.app.LocalDark
import com.getinfinitary.app.LocalPalette
import com.getinfinitary.app.PhoneTheme
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneReach
import com.getinfinitary.kit.PhoneSession

/**
 * The empty card stage: the crew's formations, their orbits scaled so eight crewmates fit an upright phone, as on the
 * iPhone. Touch pans and pinches the scene; from a keyboard the stage is one Tab stop whose arrow keys pan it, + and -
 * zoom and 0 returns to full size. The scene itself draws under the whole window (`SceneSurface`, placed by Home), lined
 * up with this frame, so nothing cuts it at the stage's edge.
 */
@Composable
fun CrewStage(session: PhoneSession, host: CrewSceneHost, focus: String?, modifier: Modifier = Modifier) {
    val palette = LocalPalette.current
    val dark = LocalDark.current
    val density = LocalDensity.current
    val board by session.taskBoard.collectAsState()
    val computers by session.computers.collectAsState()
    val mac by session.mac.collectAsState()
    val reach by session.reach.collectAsState()
    val busy by session.firstmateBusy.collectAsState()
    val cache = remember(host) { PhoneSceneRoster.Cache() }
    val read = remember(board) { SceneBoard.of(board) }
    val roster = cache.read(read, computers, mac.name, reach == PhoneReach.InReach, generation = 0, revision = System.identityHashCode(board), focus = focus)
    val pan = remember(host) { PanReading() }
    var scale by remember(host) { mutableStateOf(1.0) }
    var size by remember { mutableStateOf(PenSize(0.0, 0.0)) }
    var corner by remember { mutableStateOf(Offset.Zero) }
    var point by remember { mutableStateOf(Pt.ZERO) }
    var focused by remember { mutableStateOf(false) }
    val viewport = PhoneSceneViewport(PenSize(roster.width, roster.height), Pt(roster.homeX, roster.height / 2), size, roster.generation, scale)

    fun place(next: Pt, within: PhoneSceneViewport) { pan.point = next; pan.viewport = within; point = next }
    fun zoomTo(change: Pair<PhoneSceneViewport, Pt>) { scale = change.first.scale; place(change.second, change.first) }

    LaunchedEffect(viewport) {
        if (size.width > 0) place(viewport.placing(pan.point, pan.viewport), viewport)
    }
    DisposableEffect(host) {
        val character = host.painter.character
        CharacterReactions.shown(character, true)
        CharacterReactions.crew(host.painter.crew, true)
        onDispose {
            CharacterReactions.shown(character, false)
            CharacterReactions.crew(host.painter.crew, false)
            CharacterReactions.left(character)
            character.discardReactions(); host.painter.crew.discardEffects()
            host.painter.nextSight()
        }
    }
    LaunchedEffect(host) { session.sceneSignals.collect { CharacterReactions.signal(it.sceneSignal()) } }
    LaunchedEffect(host) { session.emotes.collect { CharacterReactions.reacted(it) } }

    val characterPalette = remember(palette, dark) { CharacterPainter.Palette.of(palette, dark) }
    val input = CrewScenePainter.Input(
        roster = roster,
        state = if (busy) CharacterState.WORKING else CharacterState.IDLE,
        offsetX = viewport.offset.width + with(density) { corner.x.toDp().value } - point.x,
        offsetY = viewport.offset.height + with(density) { corner.y.toDp().value } - point.y,
        scale = viewport.scale,
        palette = characterPalette,
        // The phone's project focus lights its project's crew and dims the rest, as on the iPhone.
        lit = PhoneFocusLight.project(held = focus, rested = null),
    )
    LaunchedEffect(input) { host.painter.input = input; host.renderer.wake() }

    Box(
        modifier
            .onGloballyPositioned { coordinates ->
                corner = coordinates.positionInWindow()
                with(density) { size = PenSize(coordinates.size.width.toDp().value.toDouble(), coordinates.size.height.toDp().value.toDouble()) }
            }
            .pointerInput(host) {
                detectTransformGestures { centroid, move, zoom, _ ->
                    val current = pan.viewport ?: return@detectTransformGestures
                    val dx = with(density) { move.x.toDp().value.toDouble() }
                    val dy = with(density) { move.y.toDp().value.toDouble() }
                    if (zoom != 1f) {
                        val anchor = with(density) { Pt(centroid.x.toDp().value.toDouble(), centroid.y.toDp().value.toDouble()) }
                        zoomTo(current.zooming(zoom.toDouble(), pan.point, anchor))
                    }
                    val now = pan.viewport ?: current
                    place(now.clamped(Pt(pan.point.x - dx, pan.point.y - dy)), now)
                }
            }
            .onFocusChanged { focused = it.isFocused }
            .onKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
                val current = pan.viewport ?: return@onKeyEvent false
                when (event.key) {
                    Key.DirectionLeft -> place(PhoneSceneTouches.panBy(-STEP, 0.0, current, pan.point), current)
                    Key.DirectionRight -> place(PhoneSceneTouches.panBy(STEP, 0.0, current, pan.point), current)
                    Key.DirectionUp -> place(PhoneSceneTouches.panBy(0.0, -STEP, current, pan.point), current)
                    Key.DirectionDown -> place(PhoneSceneTouches.panBy(0.0, STEP, current, pan.point), current)
                    Key.Plus, Key.Equals, Key.NumPadAdd -> zoomTo(PhoneSceneTouches.zoom(1.25, current, pan.point))
                    Key.Minus, Key.NumPadSubtract -> zoomTo(PhoneSceneTouches.zoom(0.8, current, pan.point))
                    Key.Zero, Key.NumPad0 -> zoomTo(PhoneSceneTouches.resetZoom(current, pan.point))
                    else -> return@onKeyEvent false
                }
                true
            }
            .focusable()
            .border(1.5.dp, if (focused) palette.accent else Color.Transparent, RoundedCornerShape(PhoneTheme.controlRadius))
            .semantics { contentDescription = PhoneMessages.`phoneSceneLabel`() }
            .testTag("crew-scene"),
    )
}

/** One arrow key's pan, in points, as on the iPhone. */
private const val STEP = 44.0
