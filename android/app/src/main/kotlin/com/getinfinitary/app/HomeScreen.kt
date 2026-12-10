package com.getinfinitary.app

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.text.format.DateFormat
import android.text.format.DateUtils
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerDefaults
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.getinfinitary.kit.PhoneCard
import com.getinfinitary.kit.PhoneCardDrafts
import com.getinfinitary.kit.PhoneCardPlace
import com.getinfinitary.kit.PhoneCardRequest
import com.getinfinitary.kit.PhoneCatchUp
import com.getinfinitary.kit.PhoneDraftSync
import com.getinfinitary.kit.PhoneError
import com.getinfinitary.kit.PhoneIntent
import com.getinfinitary.kit.PhoneIntentLedger
import com.getinfinitary.kit.PhoneJson
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneReach
import com.getinfinitary.kit.PhoneSession
import com.getinfinitary.kit.flag
import com.getinfinitary.kit.get
import com.getinfinitary.kit.list
import com.getinfinitary.kit.text
import dev.chrisbanes.haze.HazeState
import dev.chrisbanes.haze.hazeSource
import com.getinfinitary.app.scene.CharacterReactions
import com.getinfinitary.app.scene.CrewSceneHost
import com.getinfinitary.app.scene.CrewStage
import com.getinfinitary.app.scene.SceneRenderer
import com.getinfinitary.app.scene.SceneSurface
import androidx.compose.ui.semantics.testTagsAsResourceId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.atomic.AtomicReference

/** Home once a computer is joined: the top bar, the reach line, the row of cards and the change notice. */
@Composable
fun HomeScreen(home: PhoneHome, session: PhoneSession) {
    val palette = LocalPalette.current
    val view = LocalView.current
    val reach by session.reach.collectAsState()
    val cards by session.cards.collectAsState()
    val notice by session.changeNotice.collectAsState()
    val haze = remember { HazeState() }
    // Each kept body's height in pixels: the frost stays only while every one fits the GPU's largest texture (PhoneGpu).
    val bodies = remember { mutableStateMapOf<String, Int>() }
    val largest by produceState(PhoneGpu.PROMISED_TEXTURE) { value = withContext(Dispatchers.Default) { PhoneGpu.largestTexture } }
    val context = LocalContext.current
    val scene = remember(session) { CrewSceneHost(context, session) }
    DisposableEffect(scene) { onDispose { scene.release() } }
    // The captain's glass answer: frost while the scene keeps Full or Light, the solid panel at Lean.
    val frosted = rememberFrost() && PhoneGpu.bodiesFit(bodies.values, largest) && scene.kept.value.frosts
    var settings by rememberSaveable { mutableStateOf(false) }
    // A card's sound clip pauses when the captain leaves the app, as on the iPhone; their next press plays it on.
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { CardSound.pause() }

    LaunchedEffect(session) {
        session.taps.collect {
            view.performHapticFeedback(if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY)
        }
    }

    // The stage's rule: cards awaiting their author leave it unless sent back, and cards put aside wait on their task's row.
    val stage = cards.filter { (it.awaiting == null || it.sentBackAt != null) && !it.minimized && !it.isPast }
    // An empty stage shows the crew scene under the whole window; a card on stage takes its place, as on the iPhone.
    val sceneShown = stage.isEmpty()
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

    Box(
        Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }
            .then(if (sceneShown) Modifier else Modifier.background(palette.background)),
    ) {
        if (sceneShown) SceneSurface(scene.renderer, Modifier.fillMaxSize())
        Column(Modifier.fillMaxSize().hazeSource(haze).safeDrawingPadding()) {
            Spacer(Modifier.height(TOP_BAR))
            ReachLine(session, reach) { settings = true }
            if (sceneShown) CrewStage(session, scene, Modifier.weight(1f).fillMaxWidth())
            else CardRow(session, stage, bodies, Modifier.weight(1f))
        }
        // The top bar floats over the content, frosted where the phone keeps up.
        Row(
            Modifier.safeDrawingPadding().fillMaxWidth().height(TOP_BAR).padding(horizontal = PhoneTheme.space2),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = { settings = true },
                modifier = Modifier.size(48.dp).floating(haze, CircleShape, palette, frosted, if (sceneShown) OverScene(scene, "settings", 24.dp) else null).testTag("settings-button")
                    .semantics { contentDescription = PhoneMessages.`phoneCommonSettings`() },
            ) {
                Icon(PhoneIcons.settings, contentDescription = null, tint = palette.text, modifier = Modifier.size(20.dp))
            }
        }
        notice?.let { change ->
            LaunchedEffect(change.id) {
                delay(4_000)
                session.noticeShown(change)
            }
            Box(
                Modifier.safeDrawingPadding().padding(top = TOP_BAR + PhoneTheme.space2).align(Alignment.TopCenter)
                    .widthIn(max = 520.dp).padding(horizontal = PhoneTheme.space4)
                    .floating(haze, RoundedCornerShape(22.dp), palette, frosted, if (sceneShown) OverScene(scene, "notice", 22.dp) else null).padding(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space3)
                    .testTag("change-notice"),
            ) {
                Text(change.words, style = PhoneFonts.callout, color = palette.text)
            }
        }
    }
    if (settings) ComputerSheet(home, session, onClose = { settings = false })
}

private val TOP_BAR = 56.dp

/** Frosted surfaces need Android 12 and window blur on; Battery Saver and the developer option turn it off. */
@Composable
private fun rememberFrost(): Boolean {
    val context = LocalContext.current
    if (Build.VERSION.SDK_INT < 31) return false
    val windows = context.getSystemService(WindowManager::class.java)
    var on by remember { mutableStateOf(windows.isCrossWindowBlurEnabled) }
    DisposableEffect(windows) {
        val listener = java.util.function.Consumer<Boolean> { on = it }
        windows.addCrossWindowBlurEnabledListener(context.mainExecutor, listener)
        onDispose { windows.removeCrossWindowBlurEnabledListener(listener) }
    }
    return on
}

/**
 * The line under the bar: nothing in reach, the catching-up words while what was missed is read, Reaching while the phone
 * reaches, and Out of reach with its dot and since time. A press while out of reach opens Your computer.
 */
@Composable
private fun ReachLine(session: PhoneSession, reach: PhoneReach, onPress: () -> Unit) {
    val palette = LocalPalette.current
    val context = LocalContext.current
    val catchingUp by session.catchingUp.collectAsState()
    val heardAt by session.heardAt.collectAsState()
    val words = when (reach) {
        PhoneReach.InReach, PhoneReach.Removed -> return
        PhoneReach.CatchingUp ->
            if (catchingUp == PhoneCatchUp.Reload) PhoneMessages.`phoneReachReadingAgain`() else PhoneMessages.`phoneReachCatchingUp`()
        PhoneReach.Reaching -> PhoneMessages.`phoneReachReaching`()
        PhoneReach.Lost -> heardAt?.let {
            PhoneMessages.`phoneReachLineSince`(`reach` = PhoneMessages.`phoneReachOutOfReach`(), `time` = since(context, it))
        } ?: PhoneMessages.`phoneReachOutOfReach`()
    }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 32.dp).clickable(enabled = reach == PhoneReach.Lost, onClick = onPress)
            .padding(horizontal = PhoneTheme.space4).testTag("reach-line"),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(7.dp).background(if (reach == PhoneReach.Lost) palette.warning else palette.idle, CircleShape))
        Spacer(Modifier.size(PhoneTheme.space2))
        Text(words, style = PhoneFonts.micro, color = palette.secondary)
    }
}

/** The last-heard time, with its day when that was not today. */
private fun since(context: Context, at: Long): String {
    val time = DateFormat.getTimeFormat(context).format(java.util.Date(at))
    return if (DateUtils.isToday(at)) time else DateUtils.formatDateTime(context, at, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH) + " " + time
}

/**
 * Home's row of cards: one card shown, the previous and next cards' edges at its sides, and a pager under it. A card
 * keeps its body only while it is the one shown or, where the phone's memory class allows, one of its neighbours; the
 * pager composes the neighbours whose edges show either way, so the cap is held here, not by the pager.
 */
@Composable
private fun CardRow(session: PhoneSession, stage: List<PhoneCard>, bodies: MutableMap<String, Int>, modifier: Modifier) {
    val palette = LocalPalette.current
    val context = LocalContext.current
    val shown by session.shownCard.collectAsState()
    val neighbours = remember {
        // A phone with less memory for the app keeps only the card shown; one with more keeps its neighbours drawn too.
        if (context.getSystemService(ActivityManager::class.java).memoryClass >= 192) 1 else 0
    }
    val pager = rememberPagerState { stage.size }
    val scope = rememberCoroutineScope()
    LaunchedEffect(shown) {
        val index = stage.indexOfFirst { it.id == shown }
        if (index >= 0) pager.animateScrollToPage(index)
    }
    Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        HorizontalPager(
            state = pager,
            key = { stage[it].id },
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp),
            pageSpacing = 8.dp,
            beyondViewportPageCount = neighbours,
            flingBehavior = PagerDefaults.flingBehavior(pager),
            modifier = Modifier.weight(1f).widthIn(max = 576.dp).testTag("card-row"),
        ) { index ->
            val card = stage[index]
            key(card.id) {
                CardPage(session, card, shown = pager.currentPage == index, keepsBody = abs(pager.currentPage - index) <= neighbours, bodies)
            }
        }
        if (stage.size > 1) {
            Row(Modifier.height(48.dp).testTag("card-pager"), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { scope.launch { pager.animateScrollToPage((pager.currentPage - 1 + stage.size) % stage.size) } }) {
                    Icon(PhoneIcons.chevronLeft, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(18.dp))
                }
                Text(
                    PhoneMessages.`phoneCardsPagerPosition`(`position` = (pager.currentPage + 1).toString(), `total` = stage.size.toString()),
                    style = PhoneFonts.mono, color = palette.secondary,
                )
                IconButton(onClick = { scope.launch { pager.animateScrollToPage((pager.currentPage + 1) % stage.size) } }) {
                    Icon(PhoneIcons.chevronRight, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

/**
 * One card: the Mac's raised surface with its head, its body in a sandboxed WebView, its choices, the reply row and the
 * thread. A choice, a reply and putting the card aside show at the tap; a refusal takes them back with the computer's words.
 */
@Composable
private fun CardPage(session: PhoneSession, card: PhoneCard, shown: Boolean, keepsBody: Boolean, bodies: MutableMap<String, Int>) {
    val palette = LocalPalette.current
    val dark = LocalDark.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val drafts: PhoneCardDrafts = session.drafts
    val words by drafts.words.collectAsState()
    val threads by session.threads.collectAsState()
    var height by remember { mutableIntStateOf(0) }
    var reading by remember { mutableStateOf<JsonElement?>(null) }
    var busy by remember { mutableStateOf(false) }
    // A picture, diagram, recording or proof log the body asked to open.
    var presentation by remember { mutableStateOf<JsonElement?>(null) }
    // A part of the body, such as the map, opened live in its cover where it stood; the body it hands its place back to.
    var expansion by remember { mutableStateOf<PhoneCardPlace?>(null) }
    val drawnBody = remember { AtomicReference<CardBody?>() }
    val density = LocalDensity.current.density
    // The body's height reaches Home's frost in the same change that grows the WebView, so no frame draws a body
    // taller than the GPU's largest texture under the frost.
    val bodyDrawn: (Int) -> Unit = { bodies[card.id] = (it * density).toInt(); height = it }
    val drawsBody = keepsBody && CardBody.supported
    DisposableEffect(card.id, drawsBody) {
        if (drawsBody) bodies[card.id] = (height * density).toInt() else bodies.remove(card.id)
        onDispose { bodies.remove(card.id) }
    }
    val bodyRead: (JsonElement) -> Unit = { reading = it }
    // The body is built once for its offer, so its presses read whether the card is at the front now.
    val front by rememberUpdatedState(shown)
    val opens: (JsonElement) -> Unit = { if (front) presentation = it }
    val expands: (PhoneCardPlace) -> Unit = { if (front) expansion = it }
    val reply = words[card.id].orEmpty()
    val refusal by session.changesOff.collectAsState()

    val inReach = session.reach.collectAsState().value == PhoneReach.InReach
    // Its sound clip stops when the card leaves the front, ends or goes.
    LaunchedEffect(shown, card.isPast) { if (!shown || card.isPast) CardSound.stop(card.id) }
    DisposableEffect(card.id) { onDispose { CardSound.stop(card.id) } }
    // As on the iPhone, a card shown while out of reach reads its thread and is marked seen once the computer is back.
    LaunchedEffect(shown, inReach) {
        if (!shown || !inReach) return@LaunchedEffect
        session.markSeen(card)
        runCatching { session.readThread(card.id) }
    }

    fun submission(): JsonElement = card.submission(reading, fresh = reading != null)

    fun answers(): List<JsonElement> {
        val read = reading?.get("answers").list.filter { it["name"].text != PhoneCardWords.anythingElse }
            .map { if (session.homeReadsSkips || it !is JsonObject) it else JsonObject(it - "skipped") }
        return if (reply.isEmpty()) read else read + PhoneJson.obj(
            "name" to JsonPrimitive(PhoneCardWords.anythingElse), "values" to JsonArray(emptyList()),
            "changed" to JsonPrimitive(true), "written" to JsonPrimitive(reply),
        )
    }

    fun choose(action: JsonElement) {
        val id = action["id"].text ?: return
        if (action["default"].flag && card.waitsOnAnswers(reading)) {
            session.say(PhoneMessages.`phoneCardsAnswerRequiredFirst`(), card.id); return
        }
        busy = true
        val words = reply
        CharacterReactions.pressed(card.id)
        val args = listOf(JsonPrimitive(card.id), JsonPrimitive(id), JsonPrimitive("chrome"),
            PhoneJson.obj("answers" to JsonArray(answers())), submission())
        session.launch {
            try {
                if (PhoneCard.isCritique(action)) session.pressInPlace(PhoneCardRequest.`act`, args, card.id, taps = true)
                else session.change(
                    PhoneIntent.Kind.Choose(card.id, card.lifecycleId, card.offerId), PhoneCardRequest.`act`, args,
                    restore = { drafts.type(card.id, words) }, taps = true,
                )
                drafts.type(card.id, "")
            } catch (_: Exception) {
            } finally { busy = false }
        }
    }

    /** A live note's one button, Done or Got it: words in the reply go with it, as on the iPhone. */
    fun noteDone() {
        busy = true
        val words = reply
        val args = mutableListOf<JsonElement>(JsonPrimitive(card.id), submission())
        if (words.isNotEmpty()) args += PhoneJson.obj("answers" to JsonArray(listOf(PhoneJson.obj(
            "name" to JsonPrimitive(PhoneCardWords.anythingElse), "values" to JsonArray(emptyList()),
            "changed" to JsonPrimitive(true), "written" to JsonPrimitive(words),
        ))))
        CharacterReactions.pressed(card.id)
        session.launch {
            try {
                session.change(PhoneIntent.Kind.Close(card.id, card.lifecycleId, card.offerId), PhoneCardRequest.`noteDone`, args,
                    restore = { drafts.type(card.id, words) }, taps = true)
                drafts.type(card.id, "")
            } catch (_: Exception) {
            } finally { busy = false }
        }
    }

    fun send() {
        val text = reply.trim()
        if (!PhoneCard.canSendReply(text)) return
        val before = PhoneIntentLedger.captainMessages(threads[card.id])
        drafts.type(card.id, "")
        session.launch {
            runCatching {
                session.change(
                    PhoneIntent.Kind.Reply(card.id, text, before), PhoneCardRequest.`reply`,
                    listOf(JsonPrimitive(card.id), PhoneJson.obj("text" to JsonPrimitive(text), "answers" to JsonArray(answers())),
                        submission(), JsonPrimitive(false)),
                    restore = { drafts.type(card.id, text) }, taps = true,
                )
            }
        }
    }

    fun putAside() {
        CharacterReactions.pressed(card.id)
        session.launch {
            runCatching {
                session.change(
                    PhoneIntent.Kind.PutAside(card.id, card.lifecycleId, card.offerId), PhoneCardRequest.`minimize`,
                    listOf(JsonPrimitive(card.id), JsonPrimitive(true)),
                )
            }
        }
    }

    val shape = RoundedCornerShape(PhoneTheme.cardRadius)
    val shadow = PhoneTheme.cardShadows(dark).firstOrNull()
    Column(
        Modifier.fillMaxSize().padding(vertical = PhoneTheme.space2)
            .shadow(shadow?.blur?.div(2) ?: 8.dp, shape, ambientColor = shadow?.color ?: palette.background, spotColor = shadow?.color ?: palette.background)
            .clip(shape).background(palette.raised).border(1.dp, palette.line, shape)
            .verticalScroll(rememberScrollState()).testTag("card-${card.id}"),
    ) {
        Box(Modifier.fillMaxWidth().height(PhoneTheme.cardEdgeHeight(dark)).background(PhoneTheme.cardEdge(dark)))
        Row(Modifier.fillMaxWidth().padding(start = PhoneTheme.space4, end = PhoneTheme.space2, top = PhoneTheme.space3), verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f).padding(top = 6.dp)) {
                card.value["taskKey"].text?.let { Text(it, style = PhoneFonts.micro, color = palette.secondary) }
                Text(card.title, style = PhoneFonts.headline, color = palette.text, modifier = Modifier.testTag("card-title"))
            }
            // The card's one leave control: it puts the card aside, waiting on its task's row.
            IconButton(onClick = ::putAside, enabled = refusal == null, modifier = Modifier.size(48.dp).testTag("card-aside")
                .semantics { contentDescription = PhoneMessages.`phoneRecordCardAside`() }) {
                Icon(PhoneIcons.minus, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(18.dp))
            }
        }
        val bodyHeight = if (height > 0) height.dp else 48.dp
        // A revision keeps the card's id, and the body is built with the card it mounts and the offer its own choices
        // send. The computer gives a card a new offer whenever anything it shows changes, so a new offer, lifecycle,
        // ending or marks build the body again; the drafts' fill carries the answers already given across.
        // A card past the cap holds its body's last height with no page, so the row keeps its place without a WebView.
        if (!keepsBody) Box(Modifier.fillMaxWidth().height(bodyHeight).testTag("card-body-held"))
        else if (CardBody.supported) key(card.offerId, card.lifecycleId, card.body, card.actions, card.isPast, card.value["changes"]) { AndroidView(
            modifier = Modifier.fillMaxWidth().height(bodyHeight).padding(horizontal = PhoneTheme.space4).testTag("card-body"),
            factory = { viewContext ->
                CardBody(viewContext, card, dark, drafts.fill(card.id), object : CardBody.Events {
                    override fun drawn(height: Int) { bodyDrawn(height) }
                    override fun answers(reading: JsonElement) {
                        bodyRead(reading)
                        if (!card.isPast) reading["answers"]?.let { drafts.read(card.id, it) }
                    }
                    override fun draft(text: String) { drafts.type(card.id, text) }
                    override fun link(uri: android.net.Uri) { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) } }
                    override fun notice(words: String) { session.say(words, card.id) }
                    override fun present(presentation: JsonElement) { opens(presentation) }
                    override fun sound(clip: JsonElement) {
                        if (front && !card.isPast) CardSound.play(context, card.id, clip, CardBody.assets(context, session))
                    }
                    override fun expand(place: PhoneCardPlace) { expands(place) }
                    override suspend fun action(id: String, value: JsonElement): JsonElement {
                        CharacterReactions.pressed(card.id)
                        return session.change(
                            PhoneIntent.Kind.Choose(card.id, card.lifecycleId, card.offerId), PhoneCardRequest.`act`,
                            listOf(JsonPrimitive(card.id), JsonPrimitive(id), JsonPrimitive("frame"), value, submission()),
                        )
                    }
                }, scope, CardBody.assets(viewContext, session)).also { body ->
                    // Every body of a live card writes its answers to the card's draft and takes another screen's picks.
                    if (!card.isPast) body.detach = drafts.attach(card.id) { body.fill(it) }
                    drawnBody.set(body)
                }
            },
            onRelease = { drawnBody.compareAndSet(it, null); it.detach?.invoke(); it.close() },
        ) }
        if (!card.isPast && CardSound.clip?.cardId == card.id) CardSoundStrip()
        CardChoices(card, reading, enabled = !busy && refusal == null, onChoose = ::choose, onNoteDone = ::noteDone)
        ReplyRow(reply, refusal, onType = { drafts.type(card.id, it) }, onSend = ::send)
        threads[card.id]?.let { Thread(it) }
        Spacer(Modifier.height(PhoneTheme.space3))
    }
    presentation?.let { CardPresentation(it, session) { presentation = null } }
    expansion?.let { opened ->
        CardDiagramCover(card, opened, session) { place ->
            expansion = null
            place?.let { drawnBody.get()?.handBack(it) }
        }
    }
}

/**
 * The card's foot: its choices, or a live note's one button. The default is drawn muted while the body's reading counts
 * a required question with no answer, the same rule its press checks, as on the iPhone.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun CardChoices(card: PhoneCard, reading: JsonElement?, enabled: Boolean, onChoose: (JsonElement) -> Unit, onNoteDone: () -> Unit) {
    val actions = card.actions
    val noteLabel = card.value["noteDone"]["label"].text.takeIf { actions.isEmpty() && !card.isPast }
    if (actions.isEmpty() && noteLabel == null) return
    val waits = card.waitsOnAnswers(reading)
    // Choices that do not fit one line wrap onto the next, each line at the trailing edge, as the iPhone's row does.
    FlowRow(
        Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space3, vertical = PhoneTheme.space2),
        horizontalArrangement = Arrangement.spacedBy(PhoneTheme.space2, Alignment.End),
    ) {
        noteLabel?.let { label -> PhoneButton(label, primary = true, enabled = enabled, tag = "note-done", onClick = onNoteDone) }
        // The default goes last, at the trailing edge.
        for (action in actions.sortedBy { it["default"].flag }) {
            val default = action["default"].flag
            PhoneButton(
                action["label"].text ?: PhoneMessages.`phoneCardsChooseFallback`(),
                primary = default, danger = action["danger"].flag, muted = default && waits,
                enabled = enabled, tag = "card-action-${action["id"].text}",
            ) { onChoose(action) }
        }
    }
}

/** The reply row: one capsule with the send circle inside at its trailing edge, muted until it holds words. */
@Composable
private fun ReplyRow(words: String, refusal: String?, onType: (String) -> Unit, onSend: () -> Unit) {
    val palette = LocalPalette.current
    Column(Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space3)) {
        Box(Modifier.alpha(if (refusal == null) 1f else 0.5f)) {
            PhoneField(
                words, onType, PhoneMessages.`cardReplyHint`(), tag = "card-reply", enabled = refusal == null, shape = RoundedCornerShape(22.dp),
                modifier = Modifier.padding(end = 0.dp),
            )
            IconButton(
                onClick = onSend, enabled = refusal == null && words.isNotBlank(),
                modifier = Modifier.align(Alignment.CenterEnd).size(48.dp).testTag("card-send")
                    .semantics { contentDescription = PhoneMessages.`phoneCardsSendReply`() },
            ) {
                Box(
                    Modifier.size(32.dp).background(if (words.isNotBlank()) palette.accent else palette.line, CircleShape),
                    contentAlignment = Alignment.Center,
                ) { Icon(PhoneIcons.send, contentDescription = null, tint = if (words.isNotBlank()) palette.onAccent else palette.muted, modifier = Modifier.size(16.dp)) }
            }
        }
        refusal?.let { Text(it, style = PhoneFonts.caption, color = palette.secondary, modifier = Modifier.padding(top = 4.dp).testTag("changes-off")) }
    }
}

/** The card's thread: the person's words at the trailing side, marked Sending until the computer's thread carries them. */
@Composable
private fun Thread(thread: JsonElement) {
    val palette = LocalPalette.current
    val messages = thread["messages"].list
    if (messages.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space2).testTag("card-thread")) {
        Text(PhoneMessages.`cardThreadLabel`(), style = PhoneFonts.micro, color = palette.secondary)
        for (message in messages) {
            val mine = message["who"].text == "captain"
            val text = message["text"].text ?: continue
            Column(Modifier.fillMaxWidth().padding(top = PhoneTheme.space2), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
                Text(
                    text, style = PhoneFonts.callout, color = palette.text,
                    modifier = Modifier.widthIn(max = 420.dp)
                        .background(if (mine) palette.accentDim else palette.panel, RoundedCornerShape(PhoneTheme.controlRadius))
                        .padding(horizontal = PhoneTheme.space3, vertical = PhoneTheme.space2),
                )
                if (message["sending"].flag) Text(PhoneMessages.`phoneCommonSending`(), style = PhoneFonts.micro, color = palette.muted)
            }
        }
    }
}

/** Your computer: the computer shown, its reach and the address reached, and Leave, or Forget while it is out of reach. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ComputerSheet(home: PhoneHome, session: PhoneSession, onClose: () -> Unit) {
    val palette = LocalPalette.current
    val mac by session.mac.collectAsState()
    val reach by session.reach.collectAsState()
    var asking by remember { mutableStateOf(false) }
    var refused by remember { mutableStateOf<String?>(null) }
    val inReach = reach == PhoneReach.InReach
    ModalBottomSheet(onDismissRequest = onClose, containerColor = palette.panel) {
        Column(Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space4).padding(bottom = PhoneTheme.space5)) {
            Text(PhoneMessages.`phoneComputerTitle`(), style = PhoneFonts.headline, color = palette.text)
            Spacer(Modifier.height(PhoneTheme.space3))
            Row(
                Modifier.fillMaxWidth().background(palette.raised, RoundedCornerShape(PhoneTheme.cardRadius)).border(1.dp, palette.line, RoundedCornerShape(PhoneTheme.cardRadius))
                    .padding(PhoneTheme.space3).testTag("computer-row"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(PhoneIcons.computer, contentDescription = null, tint = palette.text, modifier = Modifier.size(22.dp))
                Spacer(Modifier.size(PhoneTheme.space3))
                Column(Modifier.weight(1f)) {
                    Text(mac.name, style = PhoneFonts.headline, color = palette.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(PhoneMessages.`phoneComputerCurrentConnection`(), style = PhoneFonts.caption, color = palette.secondary)
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(7.dp).background(if (inReach) palette.ok else palette.warning, CircleShape))
                        Spacer(Modifier.size(6.dp))
                        Text(
                            if (inReach) PhoneMessages.`phoneReachLive`() else PhoneMessages.`phoneReachOutOfReach`(),
                            style = PhoneFonts.micro, color = palette.text,
                        )
                        Spacer(Modifier.size(PhoneTheme.space2))
                        Text(mac.addresses.firstOrNull().orEmpty(), style = PhoneFonts.micro, color = palette.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                PhoneButton(
                    if (inReach) PhoneMessages.`phoneComputerLeaveShort`() else PhoneMessages.`phoneComputerForgetShort`(),
                    tag = "computer-leave",
                ) { asking = true }
            }
            refused?.let { Text(it, style = PhoneFonts.callout, color = palette.warning, modifier = Modifier.padding(top = PhoneTheme.space2)) }
        }
    }
    if (asking) {
        AlertDialog(
            onDismissRequest = { asking = false },
            containerColor = palette.panel,
            title = {
                Text(
                    if (inReach) PhoneMessages.`phoneComputerLeaveAsk`(`computer` = mac.name) else PhoneMessages.`phoneComputerForgetAsk`(),
                    style = PhoneFonts.headline, color = palette.text,
                )
            },
            text = {
                Text(
                    if (inReach) PhoneMessages.`phoneComputerLeaveWarning`() else PhoneMessages.`phoneComputerForgetWarning`(),
                    style = PhoneFonts.callout, color = palette.secondary,
                )
            },
            dismissButton = { PhoneButton(PhoneMessages.`phoneComputerKeep`()) { asking = false } },
            confirmButton = {
                PhoneButton(
                    if (inReach) PhoneMessages.`phoneComputerLeaveConfirm`() else PhoneMessages.`phoneComputerForgetConfirm`(),
                    danger = true, tag = "computer-leave-confirm",
                ) {
                    asking = false
                    if (inReach) home.leave { refused = it } else home.forget()
                }
            },
        )
    }
}
