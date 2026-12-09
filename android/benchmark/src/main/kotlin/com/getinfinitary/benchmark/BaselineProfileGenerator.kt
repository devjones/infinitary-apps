package com.getinfinitary.benchmark

import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import com.getinfinitary.benchmark.TestHome.clearStage
import com.getinfinitary.benchmark.TestHome.join
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Writes the app's Baseline Profile, `app/src/main/generated/baselineProfiles/baseline-prof.txt`, from the paths a
 * person takes first: the app's start, joining a computer, Home's cards and the crew scene drawing.
 */
@RunWith(AndroidJUnit4::class)
class BaselineProfileGenerator {
    @get:Rule val rule = BaselineProfileRule()

    @Test fun generate() {
        TestHome.require()
        rule.collect(packageName = TestHome.PACKAGE, includeInStartupProfile = true) {
            pressHome()
            startActivityAndWait()
            join()
            TestHome.post("revised-scroll-card")
            device.wait(Until.hasObject(By.res("card-row")), 10_000)
            clearStage()
            TestHome.post("scene-drift-card")
            clearStage()
            Thread.sleep(3_000)
        }
    }
}
