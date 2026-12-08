package com.getinfinitary.kit

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedReceiveChannelException
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.internal.ws.RealWebSocket
import okio.ByteString

/** The connection's socket: a WebSocket to the computer, or a test's stand-in. The session reads both alike. */
interface PhoneSocket {
    /** Sends one text message; throws once the socket has ended. */
    fun send(text: String)

    /** The next text message, in arrival order; throws `PhoneSocketEnded` once the socket ended. */
    suspend fun receive(): String

    /** How many pongs the computer answered so far: hearing one counts as hearing the computer. */
    val pongs: Int

    /** The computer's close code, once it closed the socket with one. */
    val closeCode: Int?

    fun cancel(code: Int = 1001)
}

class PhoneSocketEnded(val code: Int?, cause: Throwable? = null) : Exception("The connection ended", cause)

/** A dial the computer answered with an HTTP status instead of an upgrade: 401 is a phone it no longer lists. */
class PhoneDialStatus(val status: Int) : Exception("The computer answered $status")

internal class OkHttpPhoneSocket(private val maxBytes: Int) : PhoneSocket {
    private val messages = Channel<String>(Channel.UNLIMITED)
    private val open = CompletableDeferred<Unit>()
    private lateinit var socket: WebSocket
    @Volatile private var code: Int? = null
    @Volatile private var ended: Throwable? = null

    fun attach(socket: WebSocket) { this.socket = socket }

    suspend fun opened() {
        try { open.await() } catch (error: Throwable) { socket.cancel(); throw error }
    }

    val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) { open.complete(Unit) }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (text.length > maxBytes) { end(PhoneError.InvalidReply); webSocket.cancel(); return }
            messages.trySend(text)
        }

        // The contract sends text frames only; a binary one is a computer the phone does not understand.
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) { end(PhoneError.InvalidReply); webSocket.cancel() }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            this@OkHttpPhoneSocket.code = code
            webSocket.close(code, null)
            end(null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            this@OkHttpPhoneSocket.code = this@OkHttpPhoneSocket.code ?: code
            end(null)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val status = response?.code?.takeIf { it != 101 }
            open.completeExceptionally(status?.let { PhoneDialStatus(it) } ?: t)
            end(t)
        }
    }

    private fun end(cause: Throwable?) {
        if (ended == null) ended = cause ?: PhoneSocketEnded(code)
        messages.close()
    }

    override fun send(text: String) {
        if (ended != null || !socket.send(text)) throw PhoneSocketEnded(code, ended)
    }

    override suspend fun receive(): String = try {
        messages.receive()
    } catch (_: ClosedReceiveChannelException) {
        throw PhoneSocketEnded(code, ended)
    }

    // OkHttp sends the pings itself (`pingInterval`) and fails the socket when a pong is late past the next ping; its
    // count of the pongs that came back is public on its own socket class.
    override val pongs: Int get() = (socket as? RealWebSocket)?.receivedPongCount() ?: 0

    override val closeCode: Int? get() = code

    override fun cancel(code: Int) {
        if (!socket.close(code, null)) socket.cancel()
        end(null)
    }
}
