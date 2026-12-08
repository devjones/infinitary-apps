package com.getinfinitary.kit

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/**
 * The session's rules, ported from the iPhone's `ReadOnlySession` (`docs/ios.md`, "Reaching the computer"), against a
 * stand-in computer on virtual time: the hello and its first reads, the silence watch and Out of reach after the
 * patience, the replay of what was missed, a removed phone, and a change shown at the tap that the computer refuses.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class PhoneSessionTest {
    private val fixture = PhoneJson.parse(File(System.getProperty("infinitary.iosFixtures"), "PhoneIntents.json").readText())
    private val home = fixture["home"]!!
    private val mac = JoinedMac(listOf("192.168.1.20:47623"), "a".repeat(43), "phone-1", "Studio")

    @Before fun words() = EnglishWords.use()

    /** A computer's end of one connection: what the phone sent, and frames to send it. */
    private class Computer : PhoneSocket {
        val inbox = Channel<String>(Channel.UNLIMITED)
        val sent = mutableListOf<JsonObject>()
        var cancelled: Int? = null
        override var pongs = 0
        override var closeCode: Int? = null
        override fun send(text: String) {
            if (cancelled != null) throw PhoneSocketEnded(cancelled)
            sent += PhoneJson.parse(text) as JsonObject
        }
        override suspend fun receive(): String =
            inbox.receiveCatching().getOrNull() ?: throw PhoneSocketEnded(closeCode)
        override fun cancel(code: Int) { if (cancelled == null) cancelled = code; inbox.close() }
        fun frame(vararg fields: Pair<String, Any?>) { inbox.trySend(PhoneJson.write(json(fields.toMap()) as JsonObject)) }
        val invokes get() = sent.filter { it["t"].text == "invoke" }
    }

    private inner class Harness(val test: TestScope, val dials: MutableList<() -> PhoneSocket>) {
        val computers = mutableListOf<Computer>()
        val session = PhoneSession(
            mac = mac,
            dialer = { dials.removeFirstOrNull()?.invoke() ?: throw PhoneSocketEnded(null) },
            scope = test.backgroundScope,
            appVersion = "1.0.0",
            now = { test.testScheduler.currentTime },
            wall = { test.testScheduler.currentTime },
            random = { 1.0 },
            decoding = StandardTestDispatcher(test.testScheduler),
        )

        fun computer(): Computer = Computer().also { computers += it; dials += { it } }

        /** Answers every read the phone has out, as a computer holding `cards` does. */
        fun answer(computer: Computer, cards: JsonElement = home) {
            for (read in computer.invokes.drop(answeredCount[computer] ?: 0)) {
                val value: JsonElement = when (read["channel"].text) {
                    PhoneContract.cards -> cards
                    PhoneContract.feed -> JsonArray(emptyList())
                    PhoneRequest.`board`.raw -> PhoneJson.obj("tasks" to JsonArray(emptyList()))
                    PhoneRequest.`firstRun`.raw -> PhoneJson.obj("done" to JsonPrimitive(true))
                    else -> kotlinx.serialization.json.JsonNull
                }
                computer.frame("t" to "result", "id" to read["id"].whole, "ok" to true, "value" to value)
            }
            answeredCount[computer] = computer.invokes.size
            test.runCurrent()
        }
        private val answeredCount = mutableMapOf<Computer, Int>()

        fun welcome(computer: Computer, seq: Int, catchUp: String, access: String = "full") {
            computer.frame(
                "t" to "welcome", "epoch" to "e1", "seq" to seq, "catchUp" to catchUp, "access" to access,
                "name" to "Studio", "protocolVersion" to PhoneContract.version,
                "changes" to listOf(PhoneContract.catchUpShown),
            )
            test.runCurrent()
        }
    }

    private fun TestScope.harness() = Harness(this, mutableListOf())

    @Test fun theHelloNamesAndroidAndTheFirstReadsBringTheComputerInReach() = runTest {
        val h = harness()
        val computer = h.computer()
        h.session.start()
        runCurrent()
        val hello = computer.sent.first()
        assertEquals("hello", hello["t"].text)
        assertEquals("view", hello["as"].text)
        assertEquals("android", hello["system"].text)
        assertNull("A first hello has nothing to replay from", hello["cursor"])
        assertEquals(PhoneReach.Reaching, h.session.reach.value)

        h.welcome(computer, seq = 0, catchUp = "reload")
        val reads = computer.invokes.map { it["channel"].text }.toSet()
        // A computer at contract 12 or later also answers the scene's observations, which the reach waits on as on the iPhone.
        assertEquals(setOf(PhoneContract.cards, PhoneContract.feed, PhoneRequest.`lastTurn`.raw, PhoneRequest.`firstRun`.raw,
            PhoneRequest.`conversationState`.raw, PhoneRequest.`computers`.raw, PhoneRequest.`board`.raw), reads)
        assertEquals("No words before every first read answers", PhoneReach.Reaching, h.session.reach.value)
        h.answer(computer)
        assertEquals(PhoneReach.InReach, h.session.reach.value)
        assertEquals(listOf("c-chart", "c-buoys", "c-tide"), h.session.cards.value.map { it.id })
        assertTrue(h.session.canChange)
        // The computer hears how long this catch-up took, by the phone's clock.
        assertEquals("shown", computer.sent.last()["t"].text)
    }

    @Test fun silencePastThePatienceCutsTheConnectionAndTheWordsSayOutOfReach() = runTest {
        val h = harness()
        val first = h.computer()
        h.session.start()
        runCurrent()
        h.welcome(first, 0, "reload")
        h.answer(first)
        assertEquals(PhoneReach.InReach, h.session.reach.value)

        // Pongs are the computer heard: they keep In reach on a quiet connection.
        repeat(3) { advanceTimeBy(PinnedTransport.PING_EVERY_MS); first.pongs += 1 }
        advanceTimeBy(2_000)
        assertNull(first.cancelled)
        assertEquals(PhoneReach.InReach, h.session.reach.value)

        // Nothing at all for the patience: the watch cuts the socket.
        advanceTimeBy(PhoneSession.PATIENCE_MS + 1_500)
        assertEquals(1001, first.cancelled)
        assertEquals(PhoneSession.Cut.Quiet, h.session.lastCut)
        // In reach stays until the computer was last heard the patience ago, then the words follow the lost contact.
        advanceTimeBy(PhoneSession.PATIENCE_MS)
        assertEquals(PhoneReach.Lost, h.session.reach.value)
        assertFalse(h.session.canChange)
    }

    @Test fun aReplayReadsOnlyWhatWasMissedAndNamesTheCatchUp() = runTest {
        val h = harness()
        val first = h.computer()
        h.session.start()
        runCurrent()
        h.welcome(first, 0, "reload")
        h.answer(first)
        // The computer goes away; after the patience the words say Out of reach, and the next round dials again.
        val second = h.computer()
        first.cancel(1001)
        advanceTimeBy(PhoneSession.PATIENCE_MS + 1)
        runCurrent()
        val hello = second.sent.first()
        assertEquals("e1", hello["cursor"]["epoch"].text)
        assertEquals(0, hello["cursor"]["seq"].whole)

        h.welcome(second, seq = 1, catchUp = "replay")
        assertEquals(PhoneReach.CatchingUp, h.session.reach.value)
        assertEquals(PhoneCatchUp.Replay, h.session.catchingUp.value)
        assertTrue("A replay sends no first reads again", second.invokes.isEmpty())
        val withoutChart = JsonArray(home.list.filter { it["id"].text != "c-chart" })
        second.frame("t" to "push", "seq" to 1, "channel" to "inf:cards", "payload" to withoutChart)
        runCurrent()
        assertEquals(PhoneReach.InReach, h.session.reach.value)
        assertNull(h.session.catchingUp.value)
        assertEquals(listOf("c-buoys", "c-tide"), h.session.cards.value.map { it.id })
    }

    @Test fun twoRefusalsAsAPhoneTheComputerNoLongerListsMeanRemoved() = runTest {
        val h = harness()
        var removed = false
        h.session.onRemoved = { removed = true }
        h.dials += { throw PhoneDialStatus(401) }
        h.dials += { throw PhoneDialStatus(401) }
        h.session.start()
        runCurrent()
        assertEquals(PhoneReach.Lost, h.session.reach.value)
        advanceTimeBy(PhoneSession.wait(1, 1.0) + 1)
        runCurrent()
        assertEquals(PhoneReach.Removed, h.session.reach.value)
        assertTrue(removed)
    }

    @Test fun theUnpairedFrameRemovesThePhone() = runTest {
        val h = harness()
        val computer = h.computer()
        h.session.start()
        runCurrent()
        h.welcome(computer, 0, "reload")
        h.answer(computer)
        computer.frame("t" to "unpaired")
        runCurrent()
        assertEquals(PhoneReach.Removed, h.session.reach.value)
        assertTrue(h.session.cards.value.isEmpty())
        assertEquals(1000, computer.cancelled)
    }

    @Test fun aRefusedCloseReturnsTheCardWithTheComputersWords() = runTest {
        val h = harness()
        val computer = h.computer()
        h.session.start()
        runCurrent()
        h.welcome(computer, 0, "reload")
        h.answer(computer)
        val tap = backgroundScope.async {
            runCatching {
                h.session.change(
                    PhoneIntent.Kind.Close("c-chart", "life-chart-1", "offer-chart-1"),
                    PhoneCardRequest.`close`, listOf(JsonPrimitive("c-chart")),
                )
            }
        }
        runCurrent()
        assertEquals("The card leaves at the tap", listOf("c-buoys", "c-tide"), h.session.cards.value.map { it.id })
        val sent = computer.invokes.last()
        assertEquals(PhoneCardRequest.`close`.raw, sent["channel"].text)
        computer.frame("t" to "result", "id" to sent["id"].whole, "ok" to false, "error" to mapOf("message" to "The card changed."))
        runCurrent()
        assertTrue(tap.await().isFailure)
        assertEquals(listOf("c-chart", "c-buoys", "c-tide"), h.session.cards.value.map { it.id })
        assertEquals("The card changed.", h.session.changeNotice.value?.words)
        assertEquals("c-chart", h.session.changeNotice.value?.place)
    }

    @Test fun aChangeWhileOutOfReachIsRefusedWithTheReachWords() = runTest {
        val h = harness()
        h.session.start()
        runCurrent()
        val refused = runCatching { h.session.change(PhoneCardRequest.`close`, listOf(JsonPrimitive("c-chart"))) }.exceptionOrNull()
        assertEquals(PhoneError.Unavailable, refused)
        assertEquals(PhoneMessages.`phoneSessionOutOfReach`(), h.session.changeRefusal)
    }

    @Test fun roundsWaitLongerEachTimeUpToFourteenSeconds() {
        assertEquals(2_000, PhoneSession.wait(1, 1.0))
        assertEquals(8_000, PhoneSession.wait(3, 1.0))
        assertEquals(10_000, PhoneSession.wait(3, 1.25))
        assertEquals(14_000, PhoneSession.wait(5, 1.0))
        assertEquals(14_000, PhoneSession.wait(40, 1.25))
    }

    companion object {
        /** A frame's fields as JSON: maps, lists, words, numbers and flags as written in the test. */
        fun json(value: Any?): JsonElement = when (value) {
            null -> kotlinx.serialization.json.JsonNull
            is JsonElement -> value
            is String -> JsonPrimitive(value)
            is Number -> JsonPrimitive(value)
            is Boolean -> JsonPrimitive(value)
            is Map<*, *> -> JsonObject(value.entries.associate { (key, field) -> key as String to json(field) })
            is List<*> -> JsonArray(value.map(::json))
            else -> error("No JSON for $value")
        }
    }
}
