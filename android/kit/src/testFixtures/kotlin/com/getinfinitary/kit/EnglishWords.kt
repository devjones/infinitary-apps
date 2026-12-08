package com.getinfinitary.kit

import kotlinx.serialization.json.JsonObject
import java.io.File

/**
 * The kit's words in its tests: the English catalog itself, each `{fill}` put in place. Plural forms are the app's
 * resources' work (`PhoneMessagesTest`), so a count shows as its number here.
 */
object EnglishWords : PhoneWords.Source {
    private val messages: Map<String, String> by lazy {
        val folder = File(System.getProperty("infinitary.catalog") ?: error("The build names the English catalog folder"))
        folder.listFiles { file -> file.extension == "json" }.orEmpty().flatMap { file ->
            (PhoneJson.parse(file.readText()) as JsonObject).mapNotNull { (key, value) -> value.text?.let { key to it } }
        }.toMap()
    }

    override fun format(name: String, fills: List<Any>, count: Int?): String {
        var words = messages[name] ?: error("The English catalog has no $name")
        PhoneWords.fills(name).orEmpty().zip(fills).forEach { (fill, value) -> words = words.replace("{$fill}", value.toString()) }
        return words
    }

    override fun list(items: List<String>): String = items.joinToString(", ")

    fun use() { PhoneWords.source = this }
}
