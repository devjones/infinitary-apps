package com.getinfinitary.benchmark

import android.content.Intent
import android.net.Uri
import androidx.benchmark.macro.MacrobenchmarkScope
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import org.junit.Assume.assumeTrue
import java.net.HttpURLConnection
import java.net.URL

/**
 * The disposable test home the journeys join (`scripts/phone-test-home.ts`), named by two instrumentation arguments:
 * `joinLink`, an `infinitary://join` link, and `control`, its control address. Both reach the phone through
 * `adb reverse`, so they name 127.0.0.1. Without them a journey is skipped: it measures nothing without a computer.
 */
object TestHome {
    const val PACKAGE = "com.getinfinitary.app"
    private val arguments get() = InstrumentationRegistry.getArguments()
    val joinLink: String? get() = arguments.getString("joinLink")
    private val control: String? get() = arguments.getString("control")

    fun require() = assumeTrue("joinLink and control name the test home", joinLink != null && control != null)

    /** Sends one of the test home's controls, such as `scene-drift-card`, and returns its answer. */
    fun post(name: String): String {
        val connection = URL("${control!!.trimEnd('/')}/$name").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.outputStream.use { it.write("{}".toByteArray()) }
        return connection.inputStream.bufferedReader().use { it.readText() }.also { connection.disconnect() }
    }

    /** Opens the join link and accepts the app's question, which joins the test home; a joined app shows Home at once. */
    fun MacrobenchmarkScope.join() {
        startActivityAndWait(Intent(Intent.ACTION_VIEW, Uri.parse(joinLink)).setPackage(PACKAGE))
        device.wait(Until.findObject(By.textStartsWith("Join ").clickable(true)), 5_000)?.click()
        device.wait(Until.hasObject(By.res("settings-button")), 15_000)
    }

    /** Answers the card on the stage with its Got it, leaving the stage to the crew scene. */
    fun MacrobenchmarkScope.clearStage() {
        repeat(4) {
            val gotIt = device.wait(Until.findObject(By.text("Got it")), 3_000) ?: return
            gotIt.click()
            device.waitForIdle()
        }
    }
}
