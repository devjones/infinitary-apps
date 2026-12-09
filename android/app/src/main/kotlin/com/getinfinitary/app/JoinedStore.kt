package com.getinfinitary.app

import android.content.Context
import com.getinfinitary.kit.JoinedMac
import com.getinfinitary.kit.PhoneJson
import java.io.File

/**
 * The computer this phone joined: its addresses, the pin of its key, this phone's id there and its name. It lives in the
 * app's no-backup folder, so neither Android's backup nor a move to a new phone carries a joined computer along.
 */
class JoinedStore(context: Context) {
    private val file = File(context.noBackupFilesDir, "joined.json")

    fun read(): JoinedMac? = runCatching {
        if (!file.exists()) null else PhoneJson.format.decodeFromString(JoinedMac.serializer(), file.readText())
    }.getOrNull()

    fun write(mac: JoinedMac) {
        val next = File(file.parentFile, "joined.json.new")
        next.writeText(PhoneJson.format.encodeToString(JoinedMac.serializer(), mac))
        // A rename replaces the saved computer whole, so a phone that stops mid-write keeps the earlier one.
        if (!next.renameTo(file)) error("The joined computer could not be saved")
    }

    fun clear() { file.delete() }
}
