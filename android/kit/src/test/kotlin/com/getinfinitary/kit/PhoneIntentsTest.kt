package com.getinfinitary.kit

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The changes shown at the tap read the computer's snapshots as the iPhone does: both phones replay the iPhone kit's own
 * table (`PhoneIntents.json`), so a card leaves, returns or is put aside alike on either phone.
 */
class PhoneIntentsTest {
    private val fixture = PhoneJson.parse(File(System.getProperty("infinitary.iosFixtures"), "PhoneIntents.json").readText())
    private val home = PhoneCard.list(fixture["home"]!!)

    private fun kind(json: JsonElement): PhoneIntent.Kind {
        val card = json["card"].text!!
        val lifecycle = json["lifecycle"].text
        val offer = json["offer"].text
        return when (json["kind"].text) {
            "close" -> PhoneIntent.Kind.Close(card, lifecycle, offer)
            "choose" -> PhoneIntent.Kind.Choose(card, lifecycle, offer)
            "putAside" -> PhoneIntent.Kind.PutAside(card, lifecycle, offer)
            "seen" -> PhoneIntent.Kind.Seen(card, lifecycle, json["update"].text!!)
            "bringBack" -> PhoneIntent.Kind.BringBack(card)
            else -> error("The table names a kind this test does not read: ${json["kind"]}")
        }
    }

    private fun snapshot(entries: List<JsonElement>): List<PhoneCard> = entries.map { entry ->
        val card = home.first { it.id == entry["of"].text }
        val fields = card.value.toMutableMap()
        (entry["with"] as? JsonObject)?.forEach { (key, value) -> if (value is JsonNull) fields.remove(key) else fields[key] = value }
        PhoneCard.read(JsonObject(fields))
    }

    private fun ledger(kinds: List<PhoneIntent.Kind>) = PhoneIntentLedger().apply { kinds.forEach { add(it) } }

    /** The Home stage's own rule: cards awaiting their author leave it unless sent back, and cards put aside sit on their task's row. */
    private fun stage(cards: List<PhoneCard>) = cards.filter { (it.awaiting == null || it.sentBackAt != null) && !it.minimized }.map { it.id }

    @Test fun foldsAsTheSharedTableDoes() {
        val folds = fixture["folds"].list
        assertTrue(folds.isNotEmpty())
        for (fold in folds) {
            val name = fold["name"].text
            val shown = PhoneIntentFold.cards(home, ledger(fold["intents"].list.map(::kind)).intents)
            assertEquals(name, fold["stage"].list.map { it.text }, stage(shown))
            assertEquals(name, fold["aside"].list.map { it.text }, shown.filter { it.minimized }.map { it.id })
            fold["seen"]?.let { seen ->
                val marked = fold["intents"].list.map { it["card"].text }.toSet()
                assertEquals(name, seen.list.map { it.text }, shown.filter { it.id in marked && it.currentUpdateSeen }.map { it.id })
            }
        }
    }

    @Test fun readsEvidenceAsTheSharedTableDoes() {
        val entries = fixture["evidence"].list
        assertTrue(entries.isNotEmpty())
        for (entry in entries) {
            val says = PhoneIntentLedger.evidence(kind(entry["intent"]!!), PhoneSnapshot.Cards(snapshot(entry["snapshot"].list)))
            assertEquals(entry["name"].text, entry["says"].text, says?.name?.lowercase())
        }
    }

    @Test fun aRefusedCloseReturnsTheCardToItsPlace() {
        val close = PhoneIntent.Kind.Close("c-chart", "life-chart-1", "offer-chart-1")
        val ledger = PhoneIntentLedger()
        val id = ledger.add(close)
        assertEquals(listOf("c-buoys"), stage(PhoneIntentFold.cards(home, ledger.intents)))
        assertEquals(close, ledger.drop(id)?.kind)
        assertEquals(listOf("c-chart", "c-buoys"), stage(PhoneIntentFold.cards(home, ledger.intents)))
    }

    @Test fun aLostResultKeepsTheChangeUntilASnapshotAfterReconnecting() {
        val close = PhoneIntent.Kind.Close("c-chart", "life-chart-1", "offer-chart-1")
        val ledger = PhoneIntentLedger()
        ledger.lose(ledger.add(close), welcome = 1)
        // A push on the connection that lost the result says nothing yet.
        assertTrue(ledger.saw(PhoneSnapshot.Cards(home), welcome = 1).isEmpty())
        assertEquals(listOf("c-buoys"), stage(PhoneIntentFold.cards(home, ledger.intents)))
        assertEquals(listOf(close), ledger.saw(PhoneSnapshot.Cards(home), welcome = 2).map { it.kind })
        assertTrue(ledger.intents.isEmpty())
    }

    @Test fun anAcceptedChangeWaitsForTheSnapshotThatShowsIt() {
        val close = PhoneIntent.Kind.Close("c-chart", "life-chart-1", "offer-chart-1")
        val ledger = PhoneIntentLedger()
        ledger.accept(ledger.add(close))
        assertTrue(ledger.saw(PhoneSnapshot.Cards(home), welcome = 1).isEmpty())
        assertEquals(1, ledger.intents.size)
        ledger.saw(PhoneSnapshot.Cards(home.filter { it.id != "c-chart" }), welcome = 1)
        assertTrue(ledger.intents.isEmpty())
    }
}
