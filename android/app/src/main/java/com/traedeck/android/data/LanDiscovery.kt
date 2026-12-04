package com.traedeck.android.data

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Handler
import android.os.Looper
import java.net.Inet4Address

/** 局域网中通过 mDNS 发现的 TraeDeck 机器。 */
data class DiscoveredMachine(
    val serviceName: String,
    val name: String,
    val host: String,
    val port: Int,
) {
    val address: String get() = "$host:$port"
}

/**
 * 使用系统 NSD（mDNS）浏览 `_traedeck._tcp` 服务，发现同一局域网中的守护进程。
 * 回调统一切回主线程，便于直接更新 Compose 状态。
 */
class LanDiscovery(context: Context) {
    private val nsd = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val main = Handler(Looper.getMainLooper())
    private val resolved = LinkedHashMap<String, DiscoveredMachine>()

    private var listener: NsdManager.DiscoveryListener? = null
    private var onUpdate: ((List<DiscoveredMachine>) -> Unit)? = null
    private var onError: ((String) -> Unit)? = null

    fun start(
        onUpdate: (List<DiscoveredMachine>) -> Unit,
        onError: (String) -> Unit = {},
    ) {
        stop()
        this.onUpdate = onUpdate
        this.onError = onError
        resolved.clear()

        val discovery = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) = Unit

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                fail("无法启动局域网发现（错误码 $errorCode）")
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit

            override fun onDiscoveryStopped(serviceType: String) = Unit

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                resolve(serviceInfo)
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                resolved.remove(serviceInfo.serviceName)
                publish()
            }
        }

        listener = discovery
        try {
            nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discovery)
        } catch (error: Exception) {
            fail("无法启动局域网发现：${error.message ?: "未知错误"}")
        }
    }

    private fun resolve(serviceInfo: NsdServiceInfo) {
        try {
            nsd.resolveService(
                serviceInfo,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                        // 单台设备解析失败不影响其他设备
                    }

                    override fun onServiceResolved(info: NsdServiceInfo) {
                        val host = info.host ?: return
                        val address = (host as? Inet4Address)?.hostAddress ?: host.hostAddress ?: return
                        if (info.port <= 0) return
                        val name = txtName(info) ?: info.serviceName
                        resolved[info.serviceName] = DiscoveredMachine(
                            serviceName = info.serviceName,
                            name = name,
                            host = address,
                            port = info.port,
                        )
                        publish()
                    }
                },
            )
        } catch (_: Exception) {
            // 忽略并发解析失败
        }
    }

    private fun txtName(info: NsdServiceInfo): String? {
        val value = info.attributes?.get("name") ?: return null
        return String(value, Charsets.UTF_8).trim().ifEmpty { null }
    }

    private fun publish() {
        val snapshot = resolved.values.toList()
        main.post { onUpdate?.invoke(snapshot) }
    }

    private fun fail(message: String) {
        main.post { onError?.invoke(message) }
    }

    fun stop() {
        val discovery = listener
        listener = null
        onUpdate = null
        onError = null
        if (discovery != null) {
            try {
                nsd.stopServiceDiscovery(discovery)
            } catch (_: Exception) {
                // 忽略未启动或已停止的情况
            }
        }
        resolved.clear()
    }

    companion object {
        private const val SERVICE_TYPE = "_traedeck._tcp."
    }
}
