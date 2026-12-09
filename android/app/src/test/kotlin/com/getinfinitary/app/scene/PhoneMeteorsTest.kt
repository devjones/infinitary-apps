package com.getinfinitary.app.scene

import com.getinfinitary.app.scene.CharacterMachine.Fidget
import com.getinfinitary.kit.get
import com.getinfinitary.kit.list
import com.getinfinitary.kit.numeric
import com.getinfinitary.kit.text
import com.getinfinitary.kit.whole
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Replay the desktop traces from generate-phone-scene.ts. The meteor fidgets play on the phone as on the Mac (the
 * captain's ask: a few meteor shower fidgets for the first mate that look pleasing and inspire awe; the approved plan
 * lights only the crew circling the first mate and moves none of them): the carriage, eyes, lights, storm points and crew
 * light replay the desktop's own readings. The crew-play checks wait for the phone's crew scene, which seats the crew.
 */
class PhoneMeteorsTest {
    init { SceneFixtures.install() }

    private fun JsonElement?.doubles(key: String): List<Double> = this[key].list.map { it.numeric!! }

    @Test
    fun theMeteorsReplayTheDesktopsReadings() {
        val readings = SceneFixtures.readings("PhoneMeteorsTraces").list
        assertEquals(setOf("shower", "storm", "fireball"), readings.map { it["variant"].text }.toSet())
        val close = 0.000001
        val crew = listOf(0.0 to 0.0, 110.0 to -40.0, -150.0 to 60.0, 40.0 to 180.0, -90.0 to -200.0, 220.0 to 90.0)
        for (reading in readings) {
            val variant = Fidget.of(reading["variant"].text!!)!!; val et = reading["et"].numeric!!
            val label = "${variant.raw} at $et"
            val rank = reading["rank"].list.map { it.whole!! }; val home = reading.doubles("home")
            val flights = if (variant == Fidget.STORM) CharacterMeteors.flights(et, rank, home) else emptyList()
            val desktopFlights = reading["flights"].list
            assertEquals(label, desktopFlights.size, flights.size)
            for ((mine, theirs) in flights.zip(desktopFlights)) {
                for ((a, b) in listOf(mine.i.toDouble(), mine.x, mine.y, mine.dn).zip(theirs.list)) assertEquals(label, b.numeric!!, a, close)
            }
            val sky = CharacterMeteors.lights(variant, et, flights)
            assertEquals(label, reading["lights"].whole, sky.lights.size)
            for ((a, b) in listOf(sky.watch.x, sky.watch.y, sky.watch.v).zip(reading.doubles("watch"))) assertEquals(label, b, a, close)
            for ((at, theirs) in crew.zip(reading.doubles("lit"))) {
                assertEquals("$label at ${at.first}, ${at.second}", theirs, CharacterMeteors.lit(sky.lights, at.first, at.second), close)
            }
            val body = CharacterMeteors.body(variant, et)
            for ((a, b) in listOf(body.hush, body.spin, body.follow, body.wish).zip(reading.doubles("body"))) assertEquals(label, b, a, close)
            val landed = if (variant == Fidget.STORM) CharacterMeteors.landed(et, rank, home) else null
            val eyes = CharacterMeteors.eyes(variant, et, sky.watch, landed, 280 * 0.27)
            val eyeReadings = listOf(eyes.look.first, eyes.look.second, eyes.lid, eyes.wide, eyes.happy)
            for ((a, b) in eyeReadings.zip(reading.doubles("eyes"))) assertEquals(label, b, a, close)
            if (variant != Fidget.STORM) continue
            val progress = reading.doubles("progress"); val scale = reading.doubles("scale")
            val fade = reading.doubles("fade"); val white = reading.doubles("white")
            var glints = 0
            for (i in 0 until 16) {
                val v = CharacterMeteors.stormVertex(rank[i], et); val at = "$label point $i"
                assertEquals(at, progress[i], v.progress, close)
                assertEquals(at, scale[i], v.scale, close)
                assertEquals(at, fade[i], v.fade, close)
                assertEquals(at, white[i], v.white, close)
                if (v.glint != null) glints += 1
            }
            assertEquals(label, reading["glints"].whole, glints)
        }
    }
}
