package com.getinfinitary.app.scene

import com.getinfinitary.kit.get
import com.getinfinitary.kit.list
import com.getinfinitary.kit.numeric
import com.getinfinitary.kit.whole
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import kotlin.math.cos
import kotlin.math.sin

/**
 * Replay the desktop traces from generate-phone-scene.ts. The supernova fidget plays on the phone as on the Mac (the
 * captain's ask: one more fidget for the first mate, somewhat like a supernova explosion, approved reaching through the
 * crew): its curves, eyes, vertices and crew kick replay the desktop's own readings. The crew-play checks wait for the
 * phone's crew scene, which seats the crew.
 */
class PhoneSupernovaTest {
    init { SceneFixtures.install() }

    private fun JsonElement?.doubles(key: String): List<Double> = this[key].list.map { it.numeric!! }

    @Test
    fun theSupernovaReplaysTheDesktopsReadings() {
        val readings = SceneFixtures.readings("PhoneSupernovaTraces").list
        assertFalse(readings.isEmpty())
        val c = 100.0; val r = 27.0; val close = 0.000001
        for (reading in readings) {
            val et = reading["et"].numeric!!; val label = "at $et"
            assertEquals(label, reading["collapse"].numeric!!, CharacterSupernova.collapse(et), close)
            assertEquals(label, reading["front"].numeric!!, CharacterSupernova.front(et), close)
            assertEquals(label, reading["fade"].numeric!!, CharacterSupernova.fade(et), close)
            assertEquals(label, reading["flash"].numeric!!, CharacterSupernova.flash(et), close)
            assertEquals(label, reading["pulsar"].numeric!!, CharacterSupernova.pulsar(et), close)
            val body = CharacterSupernova.body(et); val eyes = CharacterSupernova.eyes(et)
            for ((mine, theirs) in listOf(body.squeeze, body.spin, body.glow).zip(reading.doubles("body"))) assertEquals(label, theirs, mine, close)
            val eyeReadings = listOf(eyes.look.first, eyes.look.second, eyes.lid, eyes.wide, eyes.gather)
            for ((mine, theirs) in eyeReadings.zip(reading.doubles("eyes"))) assertEquals(label, theirs, mine, close)
            val rank = reading["rank"].list.map { it.whole!! }; val points = reading["points"].list
            val progress = reading.doubles("progress"); val scale = reading.doubles("scale"); val white = reading.doubles("white")
            var trails = 0
            for (i in 0 until 16) {
                val base = Pt(c + cos(i * 0.4) * r, c + sin(i * 0.7) * r)
                val v = CharacterSupernova.vertex(i, rank[i].toDouble(), base, et, c, r, 3.5)
                val at = "$label vertex $i"
                assertEquals(at, points[i].list[0].numeric!!, v.point.x, close)
                assertEquals(at, points[i].list[1].numeric!!, v.point.y, close)
                assertEquals(at, progress[i], v.progress, close)
                assertEquals(at, scale[i], v.scale, close)
                assertEquals(at, white[i], v.white, close)
                if (v.trail != null) trails += 1
            }
            assertEquals(label, reading["trails"].whole, trails)
            val frame = CharacterSupernova.Frame(et, 3.5, 1.0, 81.0, 0.0)
            for ((d, theirs) in listOf(0.0, 60.0, 120.0, 180.0, 240.0).zip(reading.doubles("kick"))) {
                assertEquals("$label $d px out", theirs, CharacterSupernova.kick(d, frame), close)
            }
        }
    }
}
