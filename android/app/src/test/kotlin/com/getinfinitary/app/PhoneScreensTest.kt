package com.getinfinitary.app

import android.app.Application
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.core.app.ApplicationProvider
import com.getinfinitary.kit.JoinedMac
import com.getinfinitary.kit.PhoneCardRequest
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneReach
import com.getinfinitary.kit.PhoneSession
import com.getinfinitary.kit.PhoneWords
import com.getinfinitary.kit.StandInComputer
import com.getinfinitary.kit.get
import com.getinfinitary.kit.list
import com.getinfinitary.kit.text
import com.getinfinitary.kit.whole
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import com.getinfinitary.kit.PhoneJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit
import java.io.File

/**
 * The Android app's first screens, from INF-10375's ask: joining a computer, and Home's card row with choices shown at
 * the tap. Home reads a stand-in computer holding the iPhone kit's own Home fixture through the real session. A test
 * that names a picture takes it into `build/outputs/roborazzi`; together they cover light and dark, Arabic and 200% text.
 *
 * Robolectric has no System WebView, so a card's body is not drawn here; the emulator's live run shows it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(application = Application::class, sdk = [35], qualifiers = "w411dp-h891dp-xxhdpi")
class PhoneScreensTest {
    @get:Rule val compose = createComposeRule()

    private val context: Application = ApplicationProvider.getApplicationContext()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val pictures = File("build/outputs/roborazzi")
    private val mac = JoinedMac(listOf("192.168.1.20:47623"), "a".repeat(43), "phone-1", "Studio")

    @Before fun words() { PhoneWords.source = ResourceWords(context.resources, context.packageName) }

    @After fun end() = scope.cancel()

    /**
     * Waits for `condition` while moving the main looper's clock: the session's waits run on Robolectric's paused main
     * looper, whose clock stands still unless a test moves it.
     */
    private fun until(condition: () -> Boolean) = compose.waitUntil(5_000) {
        ShadowLooper.idleMainLooper(50, TimeUnit.MILLISECONDS)
        condition()
    }

    private fun picture(name: String) = compose.onRoot().captureRoboImage(File(pictures, "$name.png").path)

    /** A session joined to the stand-in, in reach with the fixture's cards once every first read is answered. */
    private fun inReach(computer: StandInComputer, dark: Boolean = false, cards: JsonElement = StandInComputer.home): PhoneSession {
        val session = PhoneSession(mac, { computer }, scope, "1.0.0")
        // Home is on screen first: the test's main looper runs the session only while Compose has content to idle.
        compose.setContent { PhoneLook(dark = dark) { HomeScreen(PhoneHome(context, scope, "1.0.0"), session) } }
        session.start()
        until { computer.sent.isNotEmpty() }
        computer.welcome(seq = 0, catchUp = "reload")
        // The stand-in answers each first read as it arrives; the reach waits on all of them.
        until { computer.answer(cards); session.reach.value == PhoneReach.InReach }
        return session
    }

    @Test fun joiningOffersTheCameraCodeAndAPastedLink() {
        compose.setContent { PhoneLook(dark = false) { JoinScreen(PhoneHome(context, scope, "1.0.0")) } }
        compose.onNodeWithText(PhoneMessages.`phoneJoinScanTitle`()).assertIsDisplayed()
        compose.onNodeWithText(PhoneMessages.`phoneJoinPasteTitle`()).assertIsDisplayed()
        picture("join-light")
    }

    @Test @Config(qualifiers = "+night") fun joiningInDark() {
        compose.setContent { PhoneLook(dark = true) { JoinScreen(PhoneHome(context, scope, "1.0.0")) } }
        compose.onNodeWithText(PhoneMessages.`phoneJoinScanTitle`()).assertIsDisplayed()
        picture("join-dark")
    }

    @Test @Config(qualifiers = "ar") fun joiningInArabicReadsRightToLeft() {
        compose.setContent { PhoneLook(dark = false) { JoinScreen(PhoneHome(context, scope, "1.0.0")) } }
        compose.onNodeWithText(PhoneMessages.`phoneJoinScanTitle`()).assertIsDisplayed()
        picture("join-arabic")
    }

    @Test @Config(fontScale = 2.0f) fun joiningAtTwiceTheTextSize() {
        compose.setContent { PhoneLook(dark = false) { JoinScreen(PhoneHome(context, scope, "1.0.0")) } }
        compose.onNodeWithText(PhoneMessages.`phoneJoinScanTitle`()).assertIsDisplayed()
        picture("join-text-200")
    }

    @Test fun reachingSaysSoUnderTheBar() {
        val session = PhoneSession(mac, { StandInComputer() }, scope, "1.0.0")
        session.start()
        compose.setContent { PhoneLook(dark = false) { HomeScreen(PhoneHome(context, scope, "1.0.0"), session) } }
        compose.onNodeWithTag("reach-line").assertIsDisplayed()
        compose.onNodeWithText(PhoneMessages.`phoneReachReaching`()).assertIsDisplayed()
        picture("home-reaching")
    }

    @Test fun homeShowsTheComputersCardsOnTheStage() {
        inReach(StandInComputer())
        // The fixture's third card is put aside, so the stage holds two, and the reach line says nothing while in reach.
        compose.onNodeWithText("Chart the northern entrance").assertIsDisplayed()
        compose.onNodeWithText(PhoneMessages.`phoneCardsPagerPosition`(`position` = "1", `total` = "2")).assertIsDisplayed()
        compose.onNodeWithTag("reach-line").assertDoesNotExist()
        picture("home-light")
    }

    /**
     * INF-10335's answer on graphics across phones: card bodies are capped by the phone's memory class. The neighbour
     * whose edge shows is composed by the pager either way, so the cap must hold its body back on a low-memory phone.
     */
    @Test fun aLowMemoryPhoneHoldsBackTheNeighboursBody() {
        val activities = context.getSystemService(android.app.ActivityManager::class.java)
        org.robolectric.Shadows.shadowOf(activities).setMemoryClass(128)
        inReach(StandInComputer())
        compose.onAllNodesWithTag("card-body-held").assertCountEquals(1)
    }

    @Test fun aPhoneWithMoreMemoryKeepsTheNeighboursBody() {
        val activities = context.getSystemService(android.app.ActivityManager::class.java)
        org.robolectric.Shadows.shadowOf(activities).setMemoryClass(256)
        inReach(StandInComputer())
        compose.onAllNodesWithTag("card-body-held").assertCountEquals(0)
    }

    @Test @Config(qualifiers = "+night") fun homeInDark() {
        inReach(StandInComputer(), dark = true)
        compose.onNodeWithText("Chart the northern entrance").assertIsDisplayed()
        picture("home-dark")
    }

    /**
     * The iPhone reads the shown card's thread and marks it seen when the computer comes in reach. Home draws the cards
     * while the first reads still run, so a card read only when first shown kept no thread and stayed new, as the live
     * proof showed.
     */
    @Test fun theShownCardReadsItsThreadAndIsMarkedSeenOnceInReach() {
        val computer = StandInComputer()
        inReach(computer)
        until { computer.answer(); computer.invokes.any { it["channel"].text == PhoneCardRequest.`seenUpdate`.raw } }
        val calls = computer.invokes.map { it["channel"].text to it["args"].list.firstOrNull().text }
        assertTrue("The shown card's thread is read", PhoneCardRequest.`thread`.raw to "c-chart" in calls)
        assertTrue("The shown card is marked seen", PhoneCardRequest.`seenUpdate`.raw to "c-chart" in calls)
    }

    /**
     * The iPhone's footer (INF-2794): a live note has no choices, only its one button, Done or Got it, which sends
     * `inf:cards:note-done` with the card and its submission. The live proof found Android drawing no button on a note.
     */
    @Test fun aNoteShowsItsOneButtonAndPressingItSendsNoteDone() {
        val note = PhoneJson.obj(
            "id" to JsonPrimitive("c-note"), "title" to JsonPrimitive("The tide note"), "author" to JsonPrimitive("firstmate"),
            "body" to JsonPrimitive("<p>The next tide is in the morning.</p>"), "actions" to JsonArray(emptyList()),
            "noteDone" to PhoneJson.obj("label" to JsonPrimitive("Got it"), "restWords" to JsonPrimitive("Got it · the note stays saved"),
                "closesTask" to JsonPrimitive(false)),
            "lifecycleId" to JsonPrimitive("life-note-1"), "offerId" to JsonPrimitive("offer-note-1"),
        )
        val computer = StandInComputer()
        val session = inReach(computer, cards = JsonArray(listOf(note)))
        val before = computer.invokes.size
        compose.onNodeWithTag("note-done").assertIsDisplayed()
        compose.onNodeWithText("Got it").performClick()
        until { computer.invokes.size > before }

        val done = computer.invokes.last()
        assertEquals(PhoneCardRequest.`noteDone`.raw, done["channel"].text)
        assertEquals("c-note", done["args"].list[0].text)
        assertEquals("offer-note-1", done["args"].list[1]["offerId"].text)
        until { session.cards.value.none { it.id == "c-note" } }
    }

    /**
     * The iPhone's choice wraps a label wider than the row instead of cutting it. The live proof found Android cutting
     * "Move the four newest builds to the backlog", a choice the desktop's test home offers, after its first line.
     */
    @Test fun aChoiceWiderThanTheRowWrapsItsWholeLabel() {
        val label = "Move the four newest builds to the backlog"
        val card = PhoneJson.obj(
            "id" to JsonPrimitive("c-flip"), "title" to JsonPrimitive("Crewmates are waiting in the test line"), "author" to JsonPrimitive("firstmate"),
            "body" to JsonPrimitive("<p>Four builds wait behind one long check.</p>"),
            "actions" to JsonArray(listOf(
                PhoneJson.obj("id" to JsonPrimitive("backlog"), "label" to JsonPrimitive(label)),
                PhoneJson.obj("id" to JsonPrimitive("drain"), "label" to JsonPrimitive("Let it drain"), "default" to JsonPrimitive(true)),
            )),
            "lifecycleId" to JsonPrimitive("life-flip-1"), "offerId" to JsonPrimitive("offer-flip-1"),
        )
        inReach(StandInComputer(), cards = JsonArray(listOf(card)))
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(label).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action!!.invoke(layouts)
        assertTrue("The long choice's label is drawn whole", !layouts.single().hasVisualOverflow)
        assertTrue("The long choice's label takes more than one line", layouts.single().lineCount > 1)
    }

    @Test fun aChoiceLeavesAtTheTapAndARefusalBringsItBackWithTheComputersWords() {
        val computer = StandInComputer()
        val session = inReach(computer)
        val before = computer.invokes.size
        compose.onNodeWithTag("card-action-publish").performClick()
        until { computer.invokes.size > before }

        val act = computer.invokes.last()
        assertEquals(PhoneCardRequest.`act`.raw, act["channel"].text)
        assertEquals(listOf("c-chart", "publish", "chrome"), act["args"].list.take(3).map { it.text })
        // Shown at the tap: the stage moves to the next card before the computer answers.
        until { session.cards.value.none { it.id == "c-chart" } }
        compose.onNodeWithText("The buoy count is in").assertIsDisplayed()

        computer.frame("t" to "result", "id" to act["id"].whole, "ok" to false, "error" to "The chart is already published")
        until { session.cards.value.any { it.id == "c-chart" } }
        compose.onNodeWithTag("change-notice").assertIsDisplayed()
        compose.onNodeWithText("The chart is already published").assertIsDisplayed()
        picture("home-refused")
    }
}
