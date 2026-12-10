package com.getinfinitary.app

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.getinfinitary.app.scene.CharacterReactions
import com.getinfinitary.kit.JoinLink
import com.getinfinitary.kit.JoinedMac
import com.getinfinitary.kit.PhoneError
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneSession
import com.getinfinitary.kit.PinnedDialer
import com.getinfinitary.kit.PinnedTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What the app shows and holds: the joining screen until a computer is joined, its session once one is, and the removed
 * screen once the computer forgets this phone. Used on the main thread.
 */
class PhoneHome(private val context: Context, private val scope: CoroutineScope, private val appVersion: String?) {
    sealed interface Screen {
        data object Join : Screen
        class Joined(val session: PhoneSession) : Screen
        data object Removed : Screen
    }

    val keys = PhoneKeys(context)
    private val store = JoinedStore(context)
    val nearby = NearbyComputers(context)

    private val _screen = MutableStateFlow<Screen>(Screen.Join)
    val screen: StateFlow<Screen> = _screen.asStateFlow()
    private val _offer = MutableStateFlow<JoinLink?>(null)
    /** A link waiting for the person's Join, which names the address before anything is sent. */
    val offer: StateFlow<JoinLink?> = _offer.asStateFlow()
    private val _joining = MutableStateFlow(false)
    val joining: StateFlow<Boolean> = _joining.asStateFlow()
    private val _problem = MutableStateFlow<String?>(null)
    /** Why the last join or link failed, in the words the joining screen shows. */
    val problem: StateFlow<String?> = _problem.asStateFlow()
    private var foreground = false

    init {
        store.read()?.let { open(it) }
    }

    private fun open(mac: JoinedMac) {
        val session = PhoneSession(mac, PinnedDialer({ mac.pin }, keys), scope, appVersion)
        session.onMacChanged = { runCatching { store.write(it) } }
        session.onRemoved = { store.clear(); _screen.value = Screen.Removed }
        _screen.value = Screen.Joined(session)
        if (foreground) session.start()
    }

    /** The app came to the front, or the network changed: the session reaches its computer, or looks again at once. */
    fun front() {
        foreground = true
        (_screen.value as? Screen.Joined)?.session?.start()
    }

    /** The app went to the back: the connection closes, and the next front reaches it again. */
    fun back() {
        foreground = false
        (_screen.value as? Screen.Joined)?.session?.stop()
    }

    /** A code scanned, a link pasted or an `infinitary://join` link opened: read it, and wait for the person's Join. */
    fun offer(text: String) {
        _problem.value = null
        try {
            _offer.value = JoinLink.parse(text)
        } catch (error: PhoneError) {
            _problem.value = error.message
        }
    }

    fun decline() { _offer.value = null }

    /** Joins through the offered link: the pinned preflight, then the one pairing request; nothing is sent twice. */
    fun join() {
        val link = _offer.value ?: return
        _offer.value = null
        if (_joining.value) return
        _joining.value = true
        _problem.value = null
        scope.launch {
            try {
                val mac = withContext(Dispatchers.IO) {
                    PinnedTransport(link.pin, keys, PinnedTransport.Purpose.Pairing).pair(link, deviceName())
                }
                withContext(Dispatchers.IO) { store.write(mac) }
                nearby.stop()
                // The first character a person sees after joining greets them, as on the iPhone.
                CharacterReactions.greetOnNextSight()
                open(mac)
            } catch (error: CancellationException) {
                throw error
            } catch (error: PhoneError) {
                _problem.value = error.message
            } catch (error: Exception) {
                _problem.value = PhoneMessages.`phoneJoinUnavailable`()
            } finally {
                _joining.value = false
            }
        }
    }

    /** Leave tells the computer to forget this phone first; Forget, while it is out of reach, forgets it here alone. */
    fun leave(onRefused: (String) -> Unit) {
        val session = (_screen.value as? Screen.Joined)?.session ?: return
        scope.launch {
            try {
                session.leave()
                forget()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                onRefused(error.message ?: PhoneMessages.`phoneJoinUnavailable`())
            }
        }
    }

    fun forget() {
        (_screen.value as? Screen.Joined)?.session?.stop()
        store.clear()
        _screen.value = Screen.Join
    }

    /** The removed screen's Join again. */
    fun joinAgain() { _screen.value = Screen.Join }

    /** The name the computer lists this phone by: the phone's own name, or its model. */
    private fun deviceName(): String =
        Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() }?.take(64)
            ?: Build.MODEL.take(64)
}
