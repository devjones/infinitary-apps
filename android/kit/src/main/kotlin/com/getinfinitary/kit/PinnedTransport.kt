package com.getinfinitary.kit

import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionSpec
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.TlsVersion
import java.io.IOException
import java.net.Proxy
import java.net.Socket
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * One attempt's pinned connection to a computer: TLS 1.3 only, the computer trusted by the pin of its key alone, the
 * phone's own certificate presented, and no cookies, cache, proxy, redirects or silent retries. Each attempt owns one.
 */
class PinnedTransport(private val pin: String, private val phone: PhoneIdentity, purpose: Purpose) {
    enum class Purpose { Pairing, Connection }

    private val rejectedPin = AtomicBoolean(false)
    private val answeredPreflight = AtomicBoolean(false)

    /** True once a route answered the non-mutating preflight and the one-use pairing POST started on it. */
    val preflightAnswered: Boolean get() = answeredPreflight.get()

    /** True once the computer presented a key whose pin is not the one this transport trusts. */
    val pinRejected: Boolean get() = rejectedPin.get()

    private val trust = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw CertificateException()

        // Deliberately trusts the paired public key, not the self-signed certificate's name or dates.
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            val leaf = chain?.firstOrNull()
            if (leaf == null || PhonePin.of(leaf) != pin) {
                rejectedPin.set(true)
                throw CertificateException("The computer's key is not the one this phone trusts")
            }
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private val keys = object : X509ExtendedKeyManager() {
        override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) =
            if (keyType == null || keyType.any { it == "EC" || it.startsWith("EC_") || it == "ECDSA" }) ALIAS else null

        override fun chooseEngineClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?) =
            chooseClientAlias(keyType, issuers, null)

        override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = arrayOf(ALIAS)
        override fun getCertificateChain(alias: String?): Array<X509Certificate>? = if (alias == ALIAS) arrayOf(phone.certificate) else null
        override fun getPrivateKey(alias: String?): PrivateKey? = if (alias == ALIAS) phone.privateKey else null
        override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
        override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
    }

    val client: OkHttpClient = run {
        val context = SSLContext.getInstance("TLSv1.3").apply { init(arrayOf(keys), arrayOf(trust), null) }
        val pairing = purpose == Purpose.Pairing
        OkHttpClient.Builder()
            .sslSocketFactory(context.socketFactory, trust)
            .connectionSpecs(listOf(ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS).tlsVersions(TlsVersion.TLS_1_3).build()))
            // The pin, not the name, says which computer answered; its certificate names no address the phone dials.
            .hostnameVerifier { _, _ -> true }
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            // OkHttp would send a request again on a new connection after some failures; the pairing POST spends a
            // one-use invitation, so no request is ever sent twice by the transport.
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            // A socket lives across many heartbeats, so the session's own silence watch owns its deadlines.
            .readTimeout(if (pairing) 10 else 0, TimeUnit.SECONDS)
            .writeTimeout(if (pairing) 10 else 0, TimeUnit.SECONDS)
            .callTimeout(if (pairing) 15 else 0, TimeUnit.SECONDS)
            .pingInterval(if (pairing) 0 else PING_EVERY_MS, TimeUnit.MILLISECONDS)
            .build()
    }

    fun close() {
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
    }

    /**
     * Joins through `link`: each route first answers a non-mutating `GET /connection` with 426, so even a timeout there
     * cannot spend the invitation. Once a pinned route answers, the one-use `POST /pair` goes to that route alone and is
     * never sent again on another.
     */
    suspend fun pair(link: JoinLink, name: String, routes: List<String> = link.routes): JoinedMac {
        for (address in routes) {
            try {
                val status = execute(Request.Builder().url(JoinLink.url(address, PhoneContract.connectionPath)).build()).use { it.code }
                if (status != 426) continue
            } catch (error: Exception) {
                if (rejectedPin.get()) throw PhoneError.WrongMac
                if (error is kotlinx.coroutines.CancellationException) throw error
                continue
            }
            answeredPreflight.set(true)
            try {
                return pair(link, address, name, again = false)
            } catch (error: Exception) {
                if (rejectedPin.get()) throw PhoneError.WrongMac
                if (error is PhoneError || error is kotlinx.coroutines.CancellationException) throw error
                throw PhoneError.Unavailable
            }
        }
        throw PhoneError.Unavailable
    }

    private suspend fun pair(link: JoinLink, address: String, name: String, again: Boolean): JoinedMac {
        val fields = mutableMapOf(
            "code" to JsonPrimitive(link.code), "kind" to JsonPrimitive(link.kind),
            "system" to JsonPrimitive(SYSTEM), "name" to JsonPrimitive(name),
        )
        if (again) fields["again"] = JsonPrimitive(true)
        val request = Request.Builder()
            .url(JoinLink.url(address, PhoneContract.pairPath))
            .post(PhoneJson.write(JsonObject(fields)).toRequestBody("application/json".toMediaType()))
            .build()
        val (status, text) = execute(request).use { response ->
            val body = response.body.source()
            // A reply longer than any pairing answer is refused before it is read whole.
            if (body.request(MAX_PAIR_REPLY + 1L)) throw PhoneError.InvalidReply
            response.code to body.buffer.readUtf8()
        }
        val result = runCatching { PhoneJson.parse(text) }.getOrNull() as? JsonObject ?: throw PhoneError.InvalidReply
        if (status != 201) {
            val refusal = result["refused"].text
            // This explicit refusal proves the first request did not spend the invitation, and a fresh link can
            // recover an earlier join whose success this phone never kept.
            if (status == 409 && refusal == "paired" && !again) return pair(link, address, name, again = true)
            if (refusal == "malformed") throw PhoneError.Refused(PhoneMessages.`phonePairUpdateMac`())
            if (refusal in setOf("expired", "used", "unknown")) throw PhoneError.Refused(PhoneMessages.`phonePairLinkSpent`())
            throw PhoneError.Refused(PhoneMessages.`phonePairRefused`())
        }
        val id = result["deviceId"].text
        if (result["kind"].text != "view" || id.isNullOrEmpty() || id.length > 64) throw PhoneError.InvalidReply
        return JoinedMac(addresses = link.routes, pin = link.pin, deviceId = id, name = link.computer)
    }

    /**
     * Whether the computer answers at one of `addresses`, by the same pinned, non-mutating check a join sends first. It
     * opens no session; every address is tried at once, so one that times out does not hide one that answers.
     */
    suspend fun answers(addresses: List<String>): Boolean = coroutineScope {
        addresses.mapNotNull { runCatching { JoinLink.url(it, PhoneContract.connectionPath) }.getOrNull() }
            .map { url -> async { runCatching { execute(Request.Builder().url(url).build()).use { it.code == 426 } }.getOrDefault(false) } }
            .awaitAll().any { it }
    }

    /** Opens the computer's WebSocket at `address`; returns once the pinned TLS, the phone's key and the upgrade passed. */
    suspend fun socket(address: String): PhoneSocket {
        val socket = OkHttpPhoneSocket(PhoneContract.maxFrameBytes)
        socket.attach(client.newWebSocket(Request.Builder().url(JoinLink.url(address, PhoneContract.connectionPath, websocket = true)).build(), socket.listener))
        socket.opened()
        return socket
    }

    private suspend fun execute(request: Request): Response = suspendCancellableCoroutine { continuation ->
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeOnce { resumeWithException(e) }
            override fun onResponse(call: Call, response: Response) = continuation.resumeOnce { resume(response) }
        })
    }

    private fun <T> CancellableContinuation<T>.resumeOnce(block: CancellableContinuation<T>.() -> Unit) {
        if (isActive) block()
    }

    companion object {
        const val SYSTEM = "android"
        private const val ALIAS = "phone"
        private const val MAX_PAIR_REPLY = 4096

        /** How often a quiet connection is pinged: twice in the session's patience. */
        const val PING_EVERY_MS = 10_000L
    }
}

