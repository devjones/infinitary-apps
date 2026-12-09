package com.getinfinitary.app.scene

import com.getinfinitary.kit.get
import com.getinfinitary.kit.list
import com.getinfinitary.kit.numeric
import com.getinfinitary.kit.whole
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/**
 * Replay the desktop traces from generate-phone-scene.ts. The captain approved the fixed stars - every crewmate pinned in
 * the Tasks list leaves its orbit for a place in the upper-left sky - reaching the phone's scene from the same numbers as
 * the desktop. This checks the constellation's places; the settled stages wait for the phone's crew scene, which seats
 * the crew.
 */
class PhoneFixedStarsTest {
    init { SceneFixtures.install() }

    /** Crew on each orbit after `crew` arrive in order on an empty stage: each fills the first orbit with room, then the emptiest. */
    private fun counts(crew: Int): List<Int> {
        val planes = CharacterCatalog.shared.planes
        val counts = MutableList(planes.size) { 0 }
        repeat(crew) {
            val open = counts.indices.firstOrNull { counts[it] < planes[it].capacity } ?: counts.indices.minBy { counts[it] }
            counts[open] += 1
        }
        return counts
    }

    @Test
    fun placesMatchTheDesktop() {
        val places = SceneFixtures.readings("PhoneFixedStars")["places"].list
        assertFalse(places.isEmpty())
        for (reading in places) {
            val count = reading["count"].whole!!; val crew = reading["crew"].whole!!
            val label = "$count stars over $crew crew"
            val orbits = PhoneFixedStars.orbits(counts(crew))
            val desktopOrbits = reading["orbits"].list
            assertEquals(label, desktopOrbits.map { it["plane"].whole }, orbits.map { it.plane })
            for ((orbit, desktop) in orbits.zip(desktopOrbits)) assertEquals(label, desktop["radius"].numeric!!, orbit.radius, 1e-5)
            val placed = PhoneFixedStars.places(count, orbits)
            val points = reading["points"].list
            assertEquals(label, points.size, placed.points.size)
            for ((point, desktop) in placed.points.zip(points)) {
                assertEquals(label, desktop.list[0].numeric!!, point.x, 1e-4)
                assertEquals(label, desktop.list[1].numeric!!, point.y, 1e-4)
            }
            assertEquals(label, reading["joins"].list.map { j -> j.list.map { it.whole } }, placed.joins.map { listOf(it.first, it.second) })
        }
    }
}
