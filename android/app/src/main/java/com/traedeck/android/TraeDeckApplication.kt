package com.traedeck.android

import android.app.Application
import com.traedeck.android.data.MachineStore

class TraeDeckApplication : Application() {
    lateinit var machineStore: MachineStore
        private set

    override fun onCreate() {
        super.onCreate()
        machineStore = MachineStore(this)
    }
}
