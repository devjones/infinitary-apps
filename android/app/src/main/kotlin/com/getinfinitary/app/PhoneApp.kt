package com.getinfinitary.app

import android.app.Application
import com.getinfinitary.kit.PhoneWords
import kotlinx.coroutines.MainScope

/** The process: the kit reads its words from the app's resources, and one PhoneHome outlives each activity. */
class PhoneApp : Application() {
    lateinit var home: PhoneHome
        private set
    lateinit var appearance: PhoneAppearance
        private set

    override fun onCreate() {
        super.onCreate()
        PhoneWords.source = ResourceWords(resources, packageName)
        appearance = PhoneAppearance(PreferencesSaved(this))
        home = PhoneHome(this, MainScope(), packageManager.getPackageInfo(packageName, 0).versionName)
    }
}
