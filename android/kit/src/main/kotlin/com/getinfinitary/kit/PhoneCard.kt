package com.getinfinitary.kit

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

/** One of the computer's cards, read whole; the fields Home reads are named here, the rest stays in `value`. */
class PhoneCard private constructor(val value: JsonObject) {
    val id: String get() = value["id"].text!!
    val title: String
        get() {
            val saved = value["title"].text!!
            return if (saved == PhoneContract.welcomeTitle && body.contains(PhoneContract.welcomeBodyMark)) {
                PhoneMessages.`welcomeTitle`()
            } else saved
        }
    val author: String get() = value["author"].text!!
    val meta: String? get() = value["meta"].text
    val body: String get() = value["body"].text!!
    val isFirstmateOwn: Boolean get() = author == "firstmate" && meta == "firstmate"
    val taskId: String? get() = value["taskId"].text
    val reviewTaskId: String? get() = value["reviewTaskId"].text
    val awaiting: String? get() = value["awaiting"].text
    val sentBackAt: Double? get() = value["sentBackAt"].numeric
    val offerId: String? get() = value["offerId"].text
    val lifecycleId: String? get() = value["lifecycleId"].text
    val currentUpdateId: String? get() = value["currentUpdateId"].text
    val currentUpdateSeen: Boolean get() = value["currentUpdateSeen"].flag
    val actions: List<JsonElement> get() = value["actions"].list
    val isPast: Boolean get() = !value["ending"].isNull
    val minimized: Boolean get() = value["minimized"].flag

    /** Who answers a reply under it, as the Mac's `cardAnswerer`: the first mate, or the crewmate of the card's task. */
    val takesReplies: Boolean
        get() = value["replies"] != JsonPrimitive(false) && (
            author == "firstmate" || value["answeredBy"].text == "firstmate" ||
                ((author == "crewmate" || value["answeredBy"].text == "crewmate") && taskId != null)
            )

    /** A copy with one field the intent layer folded in, never one the computer sent. */
    fun with(key: String, field: JsonElement): PhoneCard = PhoneCard(JsonObject(value + (key to field)))

    /** The answer a press sends with a card's button, as the iPhone's `submission`: which reading of the body it carries. */
    fun submission(reading: JsonElement? = null, fresh: Boolean = true): JsonObject {
        val fields = mutableMapOf<String, JsonElement>(
            "id" to JsonPrimitive(UUID.randomUUID().toString().uppercase()),
            "reading" to JsonPrimitive(if (reading == null) "none" else if (fresh) "fresh" else "fallback"),
        )
        for (key in listOf("offerId", "lifecycleId")) value[key]?.takeUnless { it is JsonNull }?.let { fields[key] = it }
        if (reading != null) {
            if (fresh) {
                for (key in listOf("questions", "questionsGap")) reading[key]?.takeUnless { it is JsonNull }?.let { fields[key] = it }
            } else fields["questionsGap"] = JsonPrimitive("no-fresh-reading")
        }
        return JsonObject(fields)
    }

    override fun equals(other: Any?): Boolean = other is PhoneCard && other.value == value
    override fun hashCode(): Int = value.hashCode()

    companion object {
        /** A card as the computer sent it; refuses one missing the fields every card has. */
        fun read(value: JsonElement): PhoneCard {
            val card = value as? JsonObject ?: throw PhoneError.InvalidReply
            if (card["id"].text == null || card["title"].text == null || card["author"].text == null ||
                card["body"].text == null || card["actions"] !is JsonArray
            ) throw PhoneError.InvalidReply
            return PhoneCard(card)
        }

        fun list(value: JsonElement): List<PhoneCard> = (value as? JsonArray ?: throw PhoneError.InvalidReply).map(::read)

        fun canSendReply(text: String): Boolean = text.isNotBlank() && text.length <= PhoneLimits.reply
    }
}
