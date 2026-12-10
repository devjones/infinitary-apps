package com.getinfinitary.kit

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * INF-2935 (INF-2928 piece 2, the captain's direction A): the phone's task record follows the Mac's. These replay the
 * desktop record's own reading of one task in each state it draws (`recordBarOf`, `recordPillToneOf`, the record's status
 * reason and why a start could not begin from `recordStartOf`, `taskTabsOf`, `recordAttentionOf`, `recordClosedLineOf`,
 * the fold under the goal, Drop task's question and `crewStateOf`), which scripts/generate-phone-scene.ts records, so the
 * phone's record says and offers what the Mac's does for the same task. The iPhone's `PhoneRecordRulesTests`, on the
 * same recording; the Files tab's own list (`PhoneTaskFiles`) is not in the Android kit yet, so its count comes from the
 * recording.
 */
class PhoneRecordRulesTest {
    @Before fun words() = EnglishWords.use()

    private val recorded: JsonElement by lazy { iosFixture("PhoneTaskRecord.generated.json") }

    @Test fun theRecordReadsAsTheMacsRecord() {
        val now = recorded["now"].numeric!!
        val cases = recorded["cases"].list
        assertTrue(cases.size > 30)
        for (reading in cases) {
            val task = PhoneTask.read(reading["row"]!!)
            val name = reading["name"].text!!
            val live = reading["live"]?.takeUnless { it.isNull }?.let(PhoneCrewLive::read)
            val bar = PhoneRecord.bar(task)
            val wantBar = reading["bar"]?.takeUnless { it.isNull }
            assertEquals("$name: the bar's end", wantBar["end"].text, bar?.end?.raw)
            assertEquals("$name: the bar's next step", wantBar["next"].text, bar?.next?.raw)
            assertEquals("$name: whether the next step waits", wantBar["blocked"].bool, bar?.blocked)
            assertEquals("$name: the pill's tone", reading["pillTone"].text, PhoneRecord.pillTone(task))
            val status = PhoneRecord.status(task, now)
            assertEquals("$name: the pill", reading["status"]["mark"].text to reading["status"]["word"].text, status.mark to status.word)
            assertEquals("$name: the reason beside the pill", reading["status"]["reason"].text, status.reason)
            assertEquals("$name: why the start could not begin, in the bar", reading["notice"].text, PhoneRecord.startNotice(task))
            val wantTabs = reading["tabs"].list
            val tabs = PhoneRecord.tabs(task, files = reading["files"]["count"].numeric!!.toInt())
            assertEquals("$name: the tabs", wantTabs.map { it["kind"].text }, tabs.map { it.id })
            assertEquals("$name: the tabs' words", wantTabs.map { it["label"].text }, tabs.map { it.label })
            for ((tab, want) in tabs.zip(wantTabs)) {
                val count = want["count"].numeric?.toInt() ?: continue
                assertEquals("$name: the ${want["label"].text} tab's count", count, tab.count)
            }
            assertEquals("$name: the crewmate's state", reading["crew"].text, PhoneRecord.crewState(task, live).raw)
            val attention = PhoneRecord.attention(task, now)
            val wantAttention = reading["attention"]?.takeUnless { it.isNull }
            assertEquals("$name: what needs attention", wantAttention["title"].text, attention?.title)
            assertEquals("$name: its guidance", wantAttention["guidance"].text, attention?.guidance)
            assertEquals("$name: where it sits and its tone",
                wantAttention["urgent"].bool to wantAttention["danger"].bool, attention?.urgent to attention?.danger)
            assertEquals("$name: how it closed", reading["closed"].text, PhoneRecord.closedLine(task)?.words(now))
            assertEquals("$name: the fold under the goal", reading["fold"].text, PhoneRecord.wordsFoldName(task))
            assertEquals("$name: the captain's later messages", reading["asks"].list.map { it.text }, PhoneRecord.asks(task).map { it.id })
            val end = bar?.end
            val drop = reading["drop"]?.takeUnless { it.isNull }
            if (end != null && end != PhoneRecord.End.dismissQuestion) {
                val refusal = PhoneRecord.dropRefusal(task, end)
                assertEquals("$name: why it cannot be dropped", drop["refusal"].text, refusal)
                assertEquals("$name: Drop task's question", drop["question"].text, if (refusal == null) PhoneRecord.dropQuestion(task, end) else null)
            } else {
                assertNull("$name: no Drop task", drop)
            }
        }
    }

    /**
     * INF-4578 piece 2: a request card stays up while the captain holds its page on the computer, so its strip on the
     * phone reads who is driving again when the Mac notes the take, though the crewmate's turn has not moved. Before, it
     * followed the turn alone and kept saying the browser was paused for the captain's help while he held it.
     */
    @Test fun aCardsBrowserStripReadsTheRecordAgainAsTheCaptainTakesItsPage() {
        val held = recorded["cases"].list.first { it["name"].text == "its browser in your hands" }
        val row = held["row"] as JsonObject
        fun task(patch: Map<String, Any?>): PhoneTask = PhoneTask.read(JsonObject(row + (json(patch) as JsonObject)))
        val updated = row["updatedAt"].numeric!!
        // Before the take: the crewmate idle, paused for the captain; the computer's note moves only `updatedAt`.
        val paused = task(mapOf("browser" to mapOf("state" to "open", "site" to "localhost:5173", "control" to "waiting")))
        val taken = task(mapOf("updatedAt" to JsonPrimitive(updated + 60_000)))
        assertEquals("the take leaves the crewmate's turn as it was", paused.activity, taken.activity)
        assertNotEquals("the take reads the strip again", PhoneRecord.browserLineRead(paused), PhoneRecord.browserLineRead(taken))
        // The crewmate answering a reply typed beside the page moves its turn, which reads it again too.
        val answering = task(mapOf("updatedAt" to JsonPrimitive(updated + 60_000), "activity" to "running"))
        assertNotEquals(PhoneRecord.browserLineRead(taken), PhoneRecord.browserLineRead(answering))
        assertEquals(PhoneRecord.browserLineRead(taken), PhoneRecord.browserLineRead(task(mapOf("updatedAt" to JsonPrimitive(updated + 60_000)))))
    }
}
