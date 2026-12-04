package com.traedeck.android.data

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlin.math.roundToLong

val AppJson = Json {
    ignoreUnknownKeys = true
    classDiscriminator = "type"
    encodeDefaults = true
}

/**
 * 兼容带小数的数值时间戳。
 * 部分文件系统返回的 mtimeMs 是浮点数（如 1795687142279.8376），
 * 严格按 Long 解析会抛出 JSON 解析异常。
 */
object LenientLongSerializer : KSerializer<Long> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("LenientLong", PrimitiveKind.STRING)

    override fun deserialize(decoder: Decoder): Long {
        if (decoder !is JsonDecoder) return decoder.decodeLong()
        val primitive = decoder.decodeJsonElement().jsonPrimitive
        return primitive.longOrNull ?: primitive.doubleOrNull?.roundToLong() ?: 0L
    }

    override fun serialize(encoder: Encoder, value: Long) {
        encoder.encodeLong(value)
    }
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
    @Serializable(with = LenientLongSerializer::class)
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
    @Serializable(with = LenientLongSerializer::class)
    val startedAt: Long,
    @Serializable(with = LenientLongSerializer::class)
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
        @Serializable(with = LenientLongSerializer::class)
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
    data class Thought(@Serializable(with = LenientLongSerializer::class) val ts: Long, val text: String) : TaskEvent

    @Serializable
    @SerialName("tool_call")
    data class ToolCall(
        @Serializable(with = LenientLongSerializer::class)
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
    data class Plan(@Serializable(with = LenientLongSerializer::class) val ts: Long, val items: List<PlanItem>) : TaskEvent

    @Serializable
    @SerialName("status")
    data class Status(@Serializable(with = LenientLongSerializer::class) val ts: Long, val status: String) : TaskEvent

    @Serializable
    @SerialName("usage")
    data class Usage(
        @Serializable(with = LenientLongSerializer::class)
        val ts: Long,
        val inputTokens: Long? = null,
        val outputTokens: Long? = null,
        val totalTokens: Long? = null,
    ) : TaskEvent

    @Serializable
    @SerialName("permission")
    data class Permission(
        @Serializable(with = LenientLongSerializer::class)
        val ts: Long,
        val requestId: String,
        val kind: String,
        val title: String,
        val options: List<PermissionOption>? = null,
    ) : TaskEvent

    @Serializable
    @SerialName("error")
    data class Error(@Serializable(with = LenientLongSerializer::class) val ts: Long, val message: String) : TaskEvent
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
