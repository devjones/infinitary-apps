package com.getinfinitary.app

import androidx.activity.compose.BackHandler
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonGroupDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.ToggleButton
import androidx.compose.material3.ToggleButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneOwnThemes
import com.getinfinitary.kit.PhoneReach
import com.getinfinitary.kit.PhoneRequest
import com.getinfinitary.kit.PhoneSession
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.testTagsAsResourceId
import com.getinfinitary.app.scene.CharacterReactions
import com.getinfinitary.app.scene.CrewSceneHost
import com.getinfinitary.app.scene.SceneRenderer
import com.getinfinitary.app.scene.SceneSurface
import dev.chrisbanes.haze.HazeState
import dev.chrisbanes.haze.hazeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/** The workspace's tabs, in the strip's order; Ctrl or Meta with 1 to 3 reaches each from a keyboard. */
enum class PhoneTab(val tag: String, val key: Key) {
    Home("tab-home", Key.One), Tasks("tab-tasks", Key.Two), Activity("tab-activity", Key.Three);

    val title: String
        get() = when (this) {
            Home -> PhoneMessages.`phoneTabHome`()
            Tasks -> PhoneMessages.`phoneTabTasks`()
            Activity -> PhoneMessages.`phoneTabActivity`()
        }

    val icon: ImageVector
        get() = when (this) {
            Home -> PhoneIcons.home
            Tasks -> PhoneIcons.tasks
            Activity -> PhoneIcons.activity
        }
}

/** The sheet over the workspace, one at a time. */
enum class PhoneSheet { None, Settings, Computer, Filter, Conversation }

/**
 * The joined computer's workspace, the iPhone's `PhoneWorkspace`: Home, Tasks and Activity under one floating top bar.
 * A compact window shows one tab at a time, picked in the bar's strip; a wide one (`PhoneLayout.wide`) keeps Tasks or
 * Activity in a sidebar beside Home. The reach line and the project's focus row sit under the bar on every tab, and the
 * change notice floats under it. A task's record opens over the list it was opened from, and back closes it first.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun PhoneWorkspace(
    home: PhoneHome,
    session: PhoneSession,
    appearance: PhoneAppearance?,
    scene: CrewSceneHost = LocalContext.current.let { context -> remember(session) { CrewSceneHost(context, session) } },
) {
    val palette = LocalPalette.current
    val reach by session.reach.collectAsState()
    val cards by session.cards.collectAsState()
    val notice by session.changeNotice.collectAsState()
    val haze = remember { HazeState() }
    // A card's sound clip pauses when the captain leaves the app, as on the iPhone; their next press plays it on.
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { CardSound.pause() }
    val bodies = remember { mutableStateMapOf<String, Int>() }
    val largest by produceState(PhoneGpu.PROMISED_TEXTURE) { value = withContext(Dispatchers.Default) { PhoneGpu.largestTexture } }
    DisposableEffect(scene) { onDispose { scene.release() } }
    // The captain's glass answer: frost while the scene keeps Full or Light, the solid panel at Lean.
    val frosted = rememberFrost() && PhoneGpu.bodiesFit(bodies.values, largest) && scene.kept.value.frosts
    var tab by rememberSaveable { mutableStateOf(PhoneTab.Home) }
    var rail by rememberSaveable { mutableStateOf(PhoneTab.Tasks) }
    var record by rememberSaveable { mutableStateOf<String?>(null) }
    var sheet by rememberSaveable { mutableStateOf(PhoneSheet.None) }
    // Whether the window is wide, as the layout below last measured it: on a compact phone a record stays set while
    // Home is shown, and Back or Escape there must not close a record nobody can see.
    var wideWindow by remember { mutableStateOf(false) }
    // Compose hands key events only to a focused node and its ancestors: when the focused field leaves with its tab or
    // record, the workspace itself takes focus so its shortcuts keep working. An open record takes focus itself, inside
    // the workspace, so its own keys (Ctrl+C, Escape) and the workspace's both reach it.
    val keys = remember { FocusRequester() }
    val draft = rememberMessageDraft()
    // Each press of the find key asks the list to open its search and take focus, even when Tasks is already shown.
    var findAsked by remember { mutableIntStateOf(0) }
    val focus = rememberProjectFocus(session)
    val mac by session.mac.collectAsState()
    val worksOwnThemes by session.homeWorksOwnThemes.collectAsState()
    // The person's own themes, worked out on the computer, are read each time it comes into reach, as the iPhone does.
    LaunchedEffect(reach, worksOwnThemes, mac.pin) {
        if (appearance == null || !worksOwnThemes || reach != PhoneReach.InReach) return@LaunchedEffect
        attempt { session.read(PhoneRequest.`ownThemes`.raw) }
            .onSuccess { appearance.heard(PhoneOwnThemes.answer(it), mac.pin) }
    }
    val stage = focus.cards(onStage(cards))
    val stageIds = stage.map { it.id }
    val lastStage = remember(session) { arrayOf(stageIds) }
    LaunchedEffect(stageIds) {
        // The last-card fidget: a stage this phone's own presses emptied has the crew scene it uncovers fidget once.
        if (stageIds.isEmpty() && CharacterReactions.clearedByPress(lastStage[0])) CharacterReactions.fidgetOnNextSight()
        lastStage[0] = stageIds
    }
    LaunchedEffect(palette.background) {
        val color = palette.background
        scene.renderer.setBackground(SceneRenderer.SceneBackground(color.red.toDouble(), color.green.toDouble(), color.blue.toDouble()))
    }

    fun openTask(id: String) { record = id }
    // A card shown from a row or a line, or from the computer, is on Home: a compact window turns to it.
    val shownCard by session.shownCard.collectAsState()
    LaunchedEffect(shownCard) { if (shownCard != null) tab = PhoneTab.Home }
    fun find() {
        record = null
        tab = PhoneTab.Tasks; rail = PhoneTab.Tasks
        findAsked += 1
    }

    BoxWithConstraints(
        Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.onPreviewKeyEvent { event ->
            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
            val command = event.isCtrlPressed || event.isMetaPressed
            when {
                command && !event.isShiftPressed && PhoneTab.entries.any { it.key == event.key } -> {
                    val picked = PhoneTab.entries.first { it.key == event.key }
                    tab = picked
                    if (picked != PhoneTab.Home) rail = picked
                    record = null
                    true
                }
                command && event.isShiftPressed && event.key == Key.F -> { find(); true }
                command && event.isShiftPressed && event.key == Key.P && focus.offered -> { sheet = PhoneSheet.Filter; true }
                command && event.key == Key.Comma -> { sheet = PhoneSheet.Settings; true }
                command && event.key == Key.I -> { sheet = PhoneSheet.Computer; true }
                // Escape closes what is on top: a record; a sheet closes itself. With nothing open it does nothing,
                // so the app is never left by Escape.
                event.key == Key.Escape && record != null && (wideWindow || tab != PhoneTab.Home) && sheet == PhoneSheet.None -> { record = null; true }
                // A Back key reaching Compose while the record holds focus would only move focus out of it (Compose
                // reads Back as leaving the focused node), so the first Back would close nothing.
                event.key == Key.Back && record != null && (wideWindow || tab != PhoneTab.Home) && sheet == PhoneSheet.None -> { record = null; true }
                else -> false
            }
        }.focusRequester(keys).focusable(),
    ) {
        val wide = PhoneLayout.wide(maxWidth.value.toInt(), maxHeight.value.toInt())
        val shown = if (wide) PhoneTab.Home else tab
        SideEffect { wideWindow = wide }
        val recordShown = record != null && (wide || tab != PhoneTab.Home)
        // An empty stage on a shown Home draws the crew scene under the whole window, as on the iPhone; a card on stage,
        // or another tab on a compact window, takes its place. A wide window's sidebar keeps its own panel over it.
        val sceneShown = stage.isEmpty() && shown == PhoneTab.Home
        fun over(key: String, radius: androidx.compose.ui.unit.Dp) = if (sceneShown) OverScene(scene, key, radius) else null
        if (sceneShown) SceneSurface(scene.renderer, Modifier.fillMaxSize())
        else Box(Modifier.fillMaxSize().background(palette.background))
        LaunchedEffect(tab, record, recordShown) { if (!recordShown) runCatching { keys.requestFocus() } }

        @Composable
        fun side(which: PhoneTab, modifier: Modifier) {
            val open = record
            if (open != null && (wide || which == PhoneTab.Tasks || which == PhoneTab.Activity)) {
                RecordPane(session, open, focus, onClose = { record = null }, modifier)
            } else when (which) {
                PhoneTab.Tasks -> TasksPane(session, focus, findAsked, ::openTask, modifier)
                PhoneTab.Activity -> ActivityPane(session, focus, frosted, ::openTask, modifier)
                PhoneTab.Home -> {}
            }
        }

        Column(Modifier.fillMaxSize().hazeSource(haze).safeDrawingPadding()) {
            Spacer(Modifier.height(TOP_BAR))
            ReachLine(session, reach) { sheet = PhoneSheet.Computer }
            FocusRow(session, focus) { sheet = PhoneSheet.Filter }
            if (wide) {
                Row(Modifier.weight(1f).fillMaxWidth()) {
                    Column(Modifier.width(380.dp).fillMaxHeight().background(palette.panel).testTag("phone-sidebar")) {
                        if (record == null) {
                            SingleChoiceSegmentedButtonRow(
                                Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space2)
                                    .testTag("sidebar-picker"),
                            ) {
                                val choices = listOf(PhoneTab.Tasks, PhoneTab.Activity)
                                choices.forEachIndexed { index, choice ->
                                    SegmentedButton(
                                        selected = rail == choice, onClick = { rail = choice },
                                        shape = SegmentedButtonDefaults.itemShape(index, choices.size),
                                        colors = SegmentedButtonDefaults.colors(
                                            activeContainerColor = palette.accentDim, activeContentColor = palette.text,
                                            inactiveContainerColor = palette.panel, inactiveContentColor = palette.secondary,
                                            activeBorderColor = palette.line, inactiveBorderColor = palette.line,
                                        ),
                                        icon = {},
                                        modifier = Modifier.testTag("sidebar-${choice.tag}"),
                                    ) { Text(choice.title, style = PhoneFonts.subheadline) }
                                }
                            }
                        }
                        side(rail, Modifier.weight(1f).fillMaxWidth())
                    }
                    HomeColumn(session, draft, stage, bodies, scene, focus.focus, haze, frosted, over("message-box", 24.dp), { sheet = PhoneSheet.Conversation }, Modifier.weight(1f))
                }
            } else when (shown) {
                PhoneTab.Home -> HomeColumn(session, draft, stage, bodies, scene, focus.focus, haze, frosted, over("message-box", 24.dp), { sheet = PhoneSheet.Conversation }, Modifier.weight(1f))
                else -> side(shown, Modifier.weight(1f).fillMaxWidth())
            }
        }

        // The top bar floats over the content, frosted where the phone keeps up.
        Row(
            Modifier.safeDrawingPadding().fillMaxWidth().height(TOP_BAR).padding(horizontal = PhoneTheme.space2),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = { sheet = PhoneSheet.Settings },
                modifier = Modifier.size(48.dp).floating(haze, CircleShape, palette, frosted, over("settings", 24.dp)).testTag("settings-button")
                    .semantics { contentDescription = PhoneMessages.`phoneCommonSettings`() },
            ) {
                Icon(PhoneIcons.settings, contentDescription = null, tint = palette.text, modifier = Modifier.size(20.dp))
            }
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                if (!wide) TabStrip(tab, haze, frosted, over("tabs", 24.dp)) { picked ->
                    tab = picked
                    if (picked != PhoneTab.Home) rail = picked
                }
            }
            if (focus.offered) {
                IconButton(
                    onClick = { sheet = PhoneSheet.Filter },
                    modifier = Modifier.size(48.dp).floating(haze, CircleShape, palette, frosted, over("project-filter", 24.dp)).testTag("project-filter")
                        .semantics { contentDescription = PhoneMessages.`phoneFilterTitle`() },
                ) {
                    Icon(PhoneIcons.filter, contentDescription = null, tint = if (focus.focus == null) palette.text else palette.accent, modifier = Modifier.size(20.dp))
                }
            } else Spacer(Modifier.size(48.dp))
        }

        notice?.let { change ->
            LaunchedEffect(change.id) {
                delay(4_000)
                session.noticeShown(change)
            }
            Box(
                Modifier.safeDrawingPadding().padding(top = TOP_BAR + PhoneTheme.space2).align(Alignment.TopCenter)
                    .widthIn(max = 520.dp).padding(horizontal = PhoneTheme.space4)
                    .floating(haze, RoundedCornerShape(22.dp), palette, frosted, over("notice", 22.dp)).padding(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space3)
                    .testTag("change-notice"),
            ) {
                Text(change.words, style = PhoneFonts.callout, color = palette.text)
            }
        }
    }

    when (sheet) {
        PhoneSheet.None -> {}
        PhoneSheet.Settings -> SettingsSheet(home, session, appearance, frosted, onClose = { sheet = PhoneSheet.None })
        PhoneSheet.Computer -> ComputerSheet(home, session, frosted, onClose = { sheet = PhoneSheet.None })
        PhoneSheet.Filter -> FilterSheet(session, focus, frosted, onClose = { sheet = PhoneSheet.None })
        PhoneSheet.Conversation -> ConversationSheet(session, focus, frosted, onClose = { sheet = PhoneSheet.None })
    }
}

/** Home: the stage's row of cards and, under it, the message box with its last two rounds. */
@Composable
private fun HomeColumn(
    session: PhoneSession,
    draft: MessageDraft,
    stage: List<com.getinfinitary.kit.PhoneCard>,
    bodies: MutableMap<String, Int>,
    scene: CrewSceneHost,
    focus: String?,
    haze: HazeState,
    frosted: Boolean,
    over: OverScene?,
    openConversation: () -> Unit,
    modifier: Modifier,
) {
    Column(modifier.fillMaxHeight().imePadding()) {
        HomeStage(session, stage, bodies, scene, focus, Modifier.weight(1f))
        MessageBox(session, draft, haze, frosted, over, openConversation)
    }
}

/**
 * The bar's strip: Home, Tasks and Activity as Material 3's connected button group, each an icon with its name read
 * aloud, the lit one filled with the accent. The icons keep the bar's own size at every text size.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun TabStrip(selected: PhoneTab, haze: HazeState, frosted: Boolean, over: OverScene?, pick: (PhoneTab) -> Unit) {
    val palette = LocalPalette.current
    Row(
        Modifier.floating(haze, RoundedCornerShape(24.dp), palette, frosted, over).padding(4.dp).testTag("phone-tabs")
            .semantics { contentDescription = PhoneMessages.`phoneWorkspaceTabs`() },
        horizontalArrangement = Arrangement.spacedBy(ButtonGroupDefaults.ConnectedSpaceBetween),
    ) {
        PhoneTab.entries.forEachIndexed { index, tab ->
            ToggleButton(
                checked = selected == tab,
                onCheckedChange = { pick(tab) },
                shapes = when (index) {
                    0 -> ButtonGroupDefaults.connectedLeadingButtonShapes()
                    PhoneTab.entries.lastIndex -> ButtonGroupDefaults.connectedTrailingButtonShapes()
                    else -> ButtonGroupDefaults.connectedMiddleButtonShapes()
                },
                colors = ToggleButtonDefaults.colors(
                    containerColor = palette.raised.copy(alpha = 0f), contentColor = palette.secondary,
                    checkedContainerColor = palette.accent, checkedContentColor = palette.onAccent,
                ),
                modifier = Modifier.width(56.dp).height(40.dp).testTag(tab.tag).semantics { contentDescription = tab.title },
            ) {
                Icon(tab.icon, contentDescription = null, modifier = Modifier.size(20.dp))
            }
        }
    }
}

/**
 * A task's record over the list it was opened from. Predictive back draws the record following the gesture and closes
 * it once the gesture commits; a cancelled gesture puts it back.
 */
@Composable
private fun RecordPane(session: PhoneSession, id: String, focus: ProjectFocus, onClose: () -> Unit, modifier: Modifier) {
    var progress by remember { mutableFloatStateOf(0f) }
    PredictiveBackHandler { gestures ->
        try {
            gestures.collect { progress = it.progress }
            onClose()
        } catch (cancelled: CancellationException) {
            progress = 0f
            throw cancelled
        }
    }
    Box(
        modifier.graphicsLayer {
            val scale = 1f - 0.08f * progress
            scaleX = scale; scaleY = scale
            translationX = size.width * 0.1f * progress
            alpha = 1f - 0.3f * progress
        },
    ) {
        TaskRecord(session, id, focus, onClose)
    }
}
