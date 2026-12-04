package com.traedeck.android.data

import java.io.IOException
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class ApiException(message: String, val status: Int) : IOException(message)

class TraeDeckApi {
    private val client = OkHttpClient.Builder().build()
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun pairInfo(baseUrl: String): PairInfo = request(
        baseUrl = normalizeBaseUrl(baseUrl),
        token = null,
        path = "/api/pair/info",
    )

    suspend fun pair(baseUrl: String, code: String): PairResponse = request(
        baseUrl = normalizeBaseUrl(baseUrl),
        token = null,
        path = "/api/pair",
        method = "POST",
        body = AppJson.encodeToString(PairInput(code)),
    )

    suspend fun machine(machine: SavedMachine): MachineInfo = request(machine, "/api/machine")

    suspend fun adapters(machine: SavedMachine): List<AdapterInfo> = request(machine, "/api/adapters")

    suspend fun projects(machine: SavedMachine): List<ProjectInfo> = request(machine, "/api/projects")

    suspend fun tasks(machine: SavedMachine): List<TaskSummary> = request(machine, "/api/tasks")

    suspend fun taskDetail(machine: SavedMachine, taskId: String): TaskDetail =
        request(machine, "/api/tasks/$taskId")

    suspend fun createTask(machine: SavedMachine, input: CreateTaskInput): TaskSummary = request(
        machine = machine,
        path = "/api/tasks",
        method = "POST",
        body = AppJson.encodeToString(input),
    )

    suspend fun sendPrompt(machine: SavedMachine, taskId: String, text: String) {
        request<Unit>(
            machine = machine,
            path = "/api/tasks/$taskId/prompt",
            method = "POST",
            body = AppJson.encodeToString(PromptInput(text)),
        )
    }

    suspend fun cancelTask(machine: SavedMachine, taskId: String) {
        request<Unit>(machine, "/api/tasks/$taskId/cancel", method = "POST", body = "{}")
    }

    suspend fun approve(machine: SavedMachine, taskId: String, requestId: String, approve: Boolean) {
        request<Unit>(
            machine = machine,
            path = "/api/tasks/$taskId/approve",
            method = "POST",
            body = AppJson.encodeToString(ApprovalInput(requestId, ApprovalDecision(approve))),
        )
    }

    /** 上传附件到守护进程，返回服务器上的绝对路径，供后续随消息发送。 */
    suspend fun upload(
        machine: SavedMachine,
        fileName: String,
        bytes: ByteArray,
        mimeType: String?,
    ): UploadedFile = withContext(Dispatchers.IO) {
        val encoded = URLEncoder.encode(fileName.ifBlank { "file" }, "UTF-8")
        val body = bytes.toRequestBody(
            mimeType?.toMediaTypeOrNull() ?: "application/octet-stream".toMediaType(),
        )
        val request = Request.Builder()
            .url("${normalizeBaseUrl(machine.baseUrl)}/api/uploads?name=$encoded")
            .header("Accept", "application/json")
            .header("Authorization", "Bearer ${machine.token}")
            .post(body)
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    val message = runCatching {
                        AppJson.parseToJsonElement(text).jsonObject["error"]?.jsonPrimitive?.content
                    }.getOrNull() ?: text.ifBlank { "HTTP ${response.code}" }
                    throw ApiException(message, response.code)
                }
                AppJson.decodeFromString<UploadedFile>(text)
            }
        } catch (error: ApiException) {
            throw error
        } catch (error: IOException) {
            throw ApiException(error.message ?: "无法连接守护进程", 0)
        }
    }

    private suspend inline fun <reified T> request(
        machine: SavedMachine,
        path: String,
        method: String = "GET",
        body: String? = null,
    ): T = request(machine.baseUrl, machine.token, path, method, body)

    private suspend inline fun <reified T> request(
        baseUrl: String,
        token: String?,
        path: String,
        method: String = "GET",
        body: String? = null,
    ): T = withContext(Dispatchers.IO) {
        val builder = Request.Builder()
            .url("${normalizeBaseUrl(baseUrl)}$path")
            .header("Accept", "application/json")
        if (!token.isNullOrBlank()) builder.header("Authorization", "Bearer $token")

        val requestBody = body?.toRequestBody(jsonMediaType)
            ?: if (method == "POST") "{}".toRequestBody(jsonMediaType) else null
        builder.method(method, requestBody)

        try {
            client.newCall(builder.build()).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    val message = runCatching {
                        AppJson.parseToJsonElement(text).jsonObject["error"]?.jsonPrimitive?.content
                    }.getOrNull() ?: text.ifBlank { "HTTP ${response.code}" }
                    throw ApiException(message, response.code)
                }
                if (T::class == Unit::class || text.isBlank()) {
                    Unit as T
                } else {
                    AppJson.decodeFromString<T>(text)
                }
            }
        } catch (error: ApiException) {
            throw error
        } catch (error: IOException) {
            throw ApiException(error.message ?: "无法连接守护进程", 0)
        }
    }
}
