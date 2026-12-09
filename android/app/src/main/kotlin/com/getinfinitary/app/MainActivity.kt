package com.getinfinitary.app

import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import android.graphics.Color as AndroidColor
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

/** The one window: joining, Home or the removed screen, as PhoneHome says. */
class MainActivity : ComponentActivity() {
    private val home get() = (application as PhoneApp).home
    private val network = object : ConnectivityManager.NetworkCallback() {
        // A new network is a reason to look again at once rather than wait out the backoff.
        override fun onAvailable(network: Network) { runOnUiThread { if (started) home.front() } }
    }
    private var started = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) intent?.let(::read)
        setContent {
            val appearance = (application as PhoneApp).appearance
            PhoneLook(appearance = appearance) {
                // The system bars' icons follow the look on screen, not only the system's own setting.
                val dark = LocalDark.current
                LaunchedEffect(dark) {
                    val bars = if (dark) SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                        else SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                    enableEdgeToEdge(bars, bars)
                }
                val screen by home.screen.collectAsState()
                // The phone keeps one computer: own themes from one that was left or forgotten leave Yours with it.
                val kept = (screen as? PhoneHome.Screen.Joined)?.session?.mac?.value?.pin
                LaunchedEffect(kept) { appearance.kept(setOfNotNull(kept)) }
                when (val shown = screen) {
                    PhoneHome.Screen.Join -> JoinScreen(home)
                    is PhoneHome.Screen.Joined -> PhoneWorkspace(home, shown.session, appearance)
                    PhoneHome.Screen.Removed -> RemovedScreen(home)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        read(intent)
    }

    /** An infinitary://join link opened from outside the app waits for the person's Join like a scanned one. */
    private fun read(intent: Intent) {
        val link = intent.data ?: return
        if (intent.action == Intent.ACTION_VIEW && link.scheme == "infinitary") home.offer(link.toString())
    }

    override fun onStart() {
        super.onStart()
        started = true
        home.front()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStop() {
        started = false
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        home.back()
        super.onStop()
    }
}
