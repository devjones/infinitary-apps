package com.getinfinitary.app.scene

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The goal's quality levels (INF-10376): "Step down after 3 late frames in 2 s or thermal headroom past 0.75; step up
 * after 20 s with no late frame and headroom under 0.5; start at the last steady level; Battery Saver caps at 30 Hz",
 * and Still "when animator duration scale is 0, the scene is hidden or the app is in the background".
 *
 * A bounded check: every sequence of up to [BOUND] events over the alphabet below, from each steady start, runs on the
 * real governor. The test keeps its own history of what happened and judges every step against the rules from it.
 */
class SceneGovernorTest {
    private enum class Event(val dt: Double) {
        LATE(0.5), ON_TIME(0.5), CALM(10.0), COOL(1.0), WARM(1.0), HOT(1.0), SAVER(0.0), HIDE(0.0), ANIMATORS(0.0)
    }

    private class History(start: SceneLevel) {
        var now = 0.0
        var steady = start
        var lastChange = 0.0
        val late = ArrayList<Double>()
        var lastLate = Double.NEGATIVE_INFINITY
        var headroom: Double? = null
    }

    @Test fun everyOrderOfEventsUpToTheBoundKeepsTheRules() {
        var sequences = 0
        val events = Event.entries
        val total = pow(events.size, BOUND)
        for (start in listOf(SceneLevel.FULL, SceneLevel.LIGHT, SceneLevel.LEAN)) {
            for (code in 0 until total) {
                val governor = SceneGovernor(start, now = 0.0)
                val h = History(start)
                var rest = code
                val trail = ArrayList<Event>()
                repeat(BOUND) {
                    val event = events[rest % events.size]; rest /= events.size
                    trail += event
                    step(governor, h, event, trail)
                }
                sequences++
            }
        }
        assertEquals(3 * total, sequences)
    }

    @Test fun aRelaunchStartsAtTheLastSteadyLevel() {
        assertEquals(SceneLevel.LIGHT, SceneGovernor(SceneLevel.LIGHT).level)
        assertEquals(SceneLevel.LEAN, SceneGovernor(SceneLevel.steady("lean")!!).level)
    }

    private fun step(g: SceneGovernor, h: History, event: Event, trail: List<Event>) {
        h.now += event.dt
        val before = g.steady
        val drawnBefore = g.level
        when (event) {
            Event.LATE -> g.frame(h.now, late = true)
            Event.ON_TIME -> g.frame(h.now, late = false)
            Event.CALM -> g.tick(h.now)
            Event.COOL -> g.headroom(h.now, 0.3)
            Event.WARM -> g.headroom(h.now, 0.6)
            Event.HOT -> g.headroom(h.now, 0.9)
            Event.SAVER -> g.batterySaver = !g.batterySaver
            Event.HIDE -> g.visible = !g.visible
            Event.ANIMATORS -> g.animatorsOn = !g.animatorsOn
        }
        val drawing = drawnBefore != SceneLevel.STILL
        if (event == Event.LATE && drawing) { h.late += h.now; h.lastLate = h.now }
        when (event) { Event.COOL -> h.headroom = 0.3; Event.WARM -> h.headroom = 0.6; Event.HOT -> h.headroom = 0.9; else -> {} }
        val after = g.steady
        fun broke(rule: String): Nothing = throw AssertionError("$rule after $trail: steady $before -> $after, drawn ${g.level}")

        // Rule 1: Battery Saver caps what is drawn at Lean, and Still holds while animations are off or the scene is hidden.
        if (!g.animatorsOn || !g.visible) { if (g.level != SceneLevel.STILL) broke("not still") }
        else if (g.batterySaver) { if (g.level < SceneLevel.LEAN) broke("saver not capped") }
        else if (g.level != g.steady) broke("drawn level is not the steady one")

        val lateInWindow = h.late.count { it > h.lastChange + 1e-9 && it >= h.now - 2.0 - 1e-9 }
        val hot = event == Event.HOT
        val crowded = event == Event.LATE && drawing && lateInWindow >= 3
        val calm = (h.headroom ?: 0.0) < 0.5 && h.now - h.lastLate >= 20.0 && h.now - h.lastChange >= 20.0

        // Rule 2: the steady level steps down one level only on the third late frame in two seconds or on heat.
        if (after > before) {
            if (after.ordinal != before.ordinal + 1) broke("stepped down more than one level")
            if (!hot && !crowded) broke("stepped down with no cause")
        } else if ((hot || crowded) && before < SceneLevel.LEAN) broke("did not step down")

        // Rule 3: the steady level steps up one level only after twenty calm seconds while headroom is under 0.5.
        val canRise = drawing && g.level != SceneLevel.STILL && event in setOf(Event.ON_TIME, Event.CALM, Event.COOL, Event.WARM)
        if (after < before) {
            if (after.ordinal != before.ordinal - 1) broke("stepped up more than one level")
            if (!calm) broke("stepped up without calm")
        } else if (canRise && calm && before > SceneLevel.FULL) broke("did not step up")

        if (after != before) { h.steady = after; h.lastChange = h.now }
        assertTrue(after != SceneLevel.STILL)
    }

    private fun pow(base: Int, exp: Int): Int { var r = 1; repeat(exp) { r *= base }; return r }

    companion object {
        const val BOUND = 7
    }
}
