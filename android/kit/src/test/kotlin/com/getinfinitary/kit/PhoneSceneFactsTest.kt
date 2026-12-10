package com.getinfinitary.kit

import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

/**
 * INF-10376's goal ports the iPhone's crew scene, which reads each computer's presence and plays the effects heard live
 * (`PhoneSceneFacts.swift`): a report, a steer that reached its crewmate, a crewmate's failed turn and a turn's tokens.
 * A replay while reconnecting plays none of them, as on the iPhone (INF-2773).
 */
class PhoneSceneFactsTest {
    private val mac = JoinedMac(listOf("192.168.1.20:47623"), "a".repeat(43), "phone-1", "Studio")

    @Before fun words() = EnglishWords.use()

    private fun TestScope.session(computer: StandInComputer) = PhoneSession(
        mac = mac,
        dialer = { computer },
        scope = backgroundScope,
        appVersion = "1.0.0",
        now = { testScheduler.currentTime },
        wall = { testScheduler.currentTime },
        random = { 1.0 },
        decoding = StandardTestDispatcher(testScheduler),
    )

    @Test fun presenceAndLiveEffectsReachTheSceneButAReplayedEffectDoesNot() = runTest {
        val computer = StandInComputer()
        val session = session(computer)
        val heard = mutableListOf<PhoneSceneSignal>()
        backgroundScope.launch { session.sceneSignals.toList(heard) }
        session.start(); runCurrent()
        computer.welcome(seq = 1, catchUp = "replay", changes = listOf(PhoneContract.sceneObservations)); runCurrent()
        computer.answer(); runCurrent()
        // The replay's own push, read once the phone is in reach: its effect is not played.
        computer.frame("t" to "push", "seq" to 1, "channel" to "inf:event", "payload" to mapOf("type" to "task_report", "taskId" to "t-old"))
        computer.frame("t" to "push", "seq" to 2, "channel" to "inf:computers:presence", "payload" to listOf(
            mapOf("id" to "mac-1", "name" to "Studio", "inReach" to true),
            mapOf("id" to "mac-2", "name" to "Laptop", "inReach" to false),
            mapOf("name" to "No id"),
        ))
        computer.frame("t" to "push", "seq" to 3, "channel" to "inf:event", "payload" to mapOf("type" to "task_report", "taskId" to "t-1"))
        computer.frame("t" to "push", "seq" to 4, "channel" to "inf:event", "payload" to mapOf("type" to "task_event", "taskId" to "t-2", "reached" to true))
        computer.frame("t" to "push", "seq" to 5, "channel" to "inf:event", "payload" to mapOf("type" to "task_event", "taskId" to "t-2"))
        computer.frame("t" to "push", "seq" to 6, "channel" to "inf:event", "payload" to mapOf("type" to "turn_failed", "taskId" to "t-3", "crewmate" to true))
        computer.frame("t" to "push", "seq" to 7, "channel" to "inf:event", "payload" to mapOf(
            "type" to "turn_end", "taskId" to "t-4", "usage" to mapOf("input" to 1200, "output" to 300, "cacheRead" to 50, "cacheWrite" to 0),
        ))
        computer.frame("t" to "push", "seq" to 8, "channel" to "inf:event", "payload" to mapOf("type" to "turn_end", "taskId" to "t-5", "usage" to mapOf("input" to 0)))
        runCurrent()

        assertEquals(
            listOf(PhoneComputerPresence("mac-1", "Studio", true), PhoneComputerPresence("mac-2", "Laptop", false)),
            session.computers.value,
        )
        assertEquals(
            listOf(
                PhoneSceneSignal(PhoneSceneSignal.Kind.Report, "t-1", 0.0),
                PhoneSceneSignal(PhoneSceneSignal.Kind.Steer, "t-2", 0.0),
                PhoneSceneSignal(PhoneSceneSignal.Kind.Failed, "t-3", 0.0),
                PhoneSceneSignal(PhoneSceneSignal.Kind.Usage, "t-4", 1550.0),
            ),
            heard,
        )
    }

    @Test fun anEmoteHeardLiveReachesTheSceneButAReplayedOneDoesNot() = runTest {
        // The iPhone plays the desktop first mate's emotes on every shown character (PhoneModel.swift, onEmote).
        val computer = StandInComputer()
        val session = session(computer)
        val heard = mutableListOf<String>()
        backgroundScope.launch { session.emotes.toList(heard) }
        session.start(); runCurrent()
        computer.welcome(seq = 1, catchUp = "replay"); runCurrent()
        computer.answer(); runCurrent()
        computer.frame("t" to "push", "seq" to 1, "channel" to "inf:event", "payload" to mapOf("type" to "firstmate_emote", "emote" to "wave"))
        computer.frame("t" to "push", "seq" to 2, "channel" to "inf:event", "payload" to mapOf("type" to "firstmate_emote", "emote" to "cheer"))
        computer.frame("t" to "push", "seq" to 3, "channel" to "inf:event", "payload" to mapOf("type" to "firstmate_emote"))
        runCurrent()
        assertEquals(listOf("cheer"), heard)
    }
}
