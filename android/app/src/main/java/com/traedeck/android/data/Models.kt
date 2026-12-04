package com.traedeck.android.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

val AppJson = Json {
    ignoreUnknownKeys = true
    classDiscriminator = "type"
    encodeDefaults = true
}

@Serializable
data class AdapterCapabilities(
    val send: Boolean = false,
    val resume: Boolean = false,
    val cancel: Boolean = false,
    val approvals: Boolean = false,
    val readonly: Boolean = false,
    val experimental: Boolean = false,
)

@Serializable
data class AdapterInfo(
    val id: String,
    val name: String,
    val source: String,
    val available: Boolean,
    val version: String? = null,
    val reason: String? = null,
    val capabilities: AdapterCapabilities = AdapterCapabilities(),
)

@Serializable
data class MachineInfo(
    val id: String,
    val name: String,
    val platform: String,
    val version: String,
    val host: String = "",
    val port: Int = 0,
    val adapters: List<AdapterInfo> = emptyList(),
)

@Serializable
data class SavedMachine(
    val id: String,
    val name: String,
    val baseUrl: String,
    val token: String,
)

@Serializable
data class ProjectInfo(
    val path: String,
    val name: String,
    val isGit: Boolean = false,
    val branch: String? = null,
    val updatedAt: Long = 0,
)

@Serializable
data class TaskSummary(
    val id: String,
    val title: String,
    val source: String,
    val backend: String,
    val status: String,
    val projectPath: String? = null,
    val sessionId: String? = null,
    val taskId: String? = null,
    val startedAt: Long,
    val updatedAt: Long,
    val lastText: String? = null,
    val error: String? = null,
    val experimental: Boolean = false,
)

@Serializable
data class PlanItem(
    val id: String? = null,
    val text: String,
    val status: String? = null,
)

@Serializable
data class PermissionOption(
    val optionId: String,
    val name: String? = null,
    val kind: String? = null,
)

@Serializable
sealed interface TaskEvent {
    @Serializable
    @SerialName("message")
    data class Message(
        val ts: Long,
        val role: String,
        val text: String,
        val replaceKey: String? = null,
        /** 桌面版 Trae 面板提供：消耗额度 */
        val cost: String? = null,
        /** 桌面版 Trae 面板提供：任务进度 */
        val progress: String? = null,
        /** 桌面版 Trae 面板提供：建议指令 */
        val suggestions: List<String> = emptyList(),
    ) : TaskEvent

    @Serializable
    @SerialName("thought")
    data class Thought(val ts: Long, val text: String) : TaskEvent

    @Serializable
    @SerialName("tool_call")
    data class ToolCall(
        val ts: Long,
        val id: String,
        val name: String,
        val status: String,
        val input: JsonElement? = null,
        val output: String? = null,
        val diff: String? = null,
    ) : TaskEvent

    @Serializable
    @SerialName("plan")
    data class Plan(val ts: Long, val items: List<PlanItem>) : TaskEvent

    @Serializable
    @SerialName("status")
    data class Status(val ts: Long, val status: String) : TaskEvent

    @Serializable
    @SerialName("usage")
    data class Usage(
        val ts: Long,
        val inputTokens: Long? = null,
        val outputTokens: Long? = null,
        val totalTokens: Long? = null,
    ) : TaskEvent

    @Serializable
    @SerialName("permission")
    data class Permission(
        val ts: Long,
        val requestId: String,
        val kind: String,
        val title: String,
        val options: List<PermissionOption>? = null,
    ) : TaskEvent

    @Serializable
    @SerialName("error")
    data class Error(val ts: Long, val message: String) : TaskEvent
}

@Serializable
data class UploadedFile(
    val path: String,
    val name: String,
    val size: Long = 0,
)

@Serializable
data class TaskDetail(
    val task: TaskSummary,
    val events: List<TaskEvent>,
)

@Serializable
data class CreateTaskInput(
    val projectPath: String,
    val prompt: String,
    val title: String? = null,
    val backend: String? = null,
)

@Serializable
data class PromptInput(val text: String)

@Serializable
data class ApprovalInput(
    val requestId: String,
    val decision: ApprovalDecision,
)

@Serializable
data class ApprovalDecision(val approve: Boolean)

@Serializable
data class PairInput(val code: String)

@Serializable
data class PairResponse(
    val token: String,
    val machine: MachineInfo,
)

@Serializable
data class PairInfo(
    val machineId: String,
    val name: String,
    val host: String,
    val port: Int,
    val requiresPairing: Boolean = true,
)

sealed interface SocketUpdate {
    data object Connected : SocketUpdate
    data class Disconnected(val message: String?) : SocketUpdate
    data class Hello(val machine: MachineInfo) : SocketUpdate
    data class Event(val taskId: String, val event: TaskEvent) : SocketUpdate
    data class Task(val task: TaskSummary) : SocketUpdate
    data class Adapters(val adapters: List<AdapterInfo>) : SocketUpdate
}
