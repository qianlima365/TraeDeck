package com.traedeck.android.data

import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.HttpUrl.Companion.toHttpUrl

class TraeDeckSocket {
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    fun updates(machine: SavedMachine): Flow<SocketUpdate> = callbackFlow {
        var socket: WebSocket? = null
        var stopped = false
        var attempts = 0
        val reconnectScheduled = AtomicBoolean(false)
        lateinit var connect: () -> Unit

        fun scheduleReconnect(message: String?) {
            if (stopped || !isActive || !reconnectScheduled.compareAndSet(false, true)) return
            trySend(SocketUpdate.Disconnected(message))
            attempts += 1
            val waitMs = minOf(15_000L, 1_000L * (1L shl minOf(attempts, 4)))
            launch {
                delay(waitMs)
                reconnectScheduled.set(false)
                if (!stopped && isActive) connect()
            }
        }

        connect = block@{
            if (stopped || !isActive) return@block
            val url = "${machine.baseUrl}/ws".toHttpUrl().newBuilder()
                .addQueryParameter("token", machine.token)
                .build()
            socket = client.newWebSocket(
                Request.Builder().url(url).build(),
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        attempts = 0
                        reconnectScheduled.set(false)
                        trySend(SocketUpdate.Connected)
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        runCatching { parseMessage(text) }
                            .onSuccess { it?.let(::trySend) }
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        scheduleReconnect(t.message)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        scheduleReconnect(reason.ifBlank { "连接已断开" })
                    }
                },
            )
        }

        connect()
        awaitClose {
            stopped = true
            socket?.close(1000, "页面关闭")
            socket?.cancel()
        }
    }.flowOn(Dispatchers.IO)

    private fun parseMessage(text: String): SocketUpdate? {
        val root = AppJson.parseToJsonElement(text) as JsonObject
        return when (root["type"]?.jsonPrimitive?.content) {
            "hello" -> SocketUpdate.Hello(AppJson.decodeFromJsonElement(root.getValue("machine")))
            "event" -> SocketUpdate.Event(
                taskId = root.getValue("taskId").jsonPrimitive.content,
                event = AppJson.decodeFromJsonElement(root.getValue("event")),
            )
            "task" -> SocketUpdate.Task(AppJson.decodeFromJsonElement(root.getValue("task")))
            "adapters" -> SocketUpdate.Adapters(
                AppJson.decodeFromJsonElement(root.getValue("adapters")),
            )
            else -> null
        }
    }
}
