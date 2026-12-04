package com.traedeck.android.ui

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.traedeck.android.TraeDeckApplication
import com.traedeck.android.data.AdapterInfo
import com.traedeck.android.data.CreateTaskInput
import com.traedeck.android.data.MachineInfo
import com.traedeck.android.data.ProjectInfo
import com.traedeck.android.data.SavedMachine
import com.traedeck.android.data.SocketUpdate
import com.traedeck.android.data.TaskDetail
import com.traedeck.android.data.TaskEvent
import com.traedeck.android.data.TaskSummary
import com.traedeck.android.data.TraeDeckApi
import com.traedeck.android.data.TraeDeckSocket
import com.traedeck.android.data.UploadedFile
import com.traedeck.android.data.normalizeBaseUrl
import com.traedeck.android.data.parsePairLink
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private val TERMINAL_STATUSES = setOf("completed", "failed", "cancelled", "interrupted")
private const val MAX_UPLOAD_BYTES = 25 * 1024 * 1024

data class AppUiState(
    val machines: List<SavedMachine> = emptyList(),
    val selectedMachine: SavedMachine? = null,
    val machineInfo: MachineInfo? = null,
    val adapters: List<AdapterInfo> = emptyList(),
    val projects: List<ProjectInfo> = emptyList(),
    val tasks: List<TaskSummary> = emptyList(),
    val filter: String = "all",
    val socketConnected: Boolean = false,
    val socketMessage: String? = null,
    val busy: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    val lastProjectPath: String = "",
    val lastBackend: String = "",
)

data class ChatUiState(
    val taskId: String? = null,
    val task: TaskSummary? = null,
    val events: List<TaskEvent> = emptyList(),
    val isDraft: Boolean = false,
    val projectPath: String = "",
    val backend: String = "",
    val attachments: List<UploadedFile> = emptyList(),
    val uploading: Boolean = false,
    val loading: Boolean = false,
    val actionPending: Boolean = false,
    val error: String? = null,
)

class AppViewModel(application: Application) : AndroidViewModel(application) {
    private val store = (application as TraeDeckApplication).machineStore
    private val api = TraeDeckApi()
    private val socket = TraeDeckSocket()

    private val _state = MutableStateFlow(AppUiState())
    val state: StateFlow<AppUiState> = _state.asStateFlow()

    private val _chat = MutableStateFlow(ChatUiState())
    val chat: StateFlow<ChatUiState> = _chat.asStateFlow()

    private var chatJob: Job? = null

    init {
        viewModelScope.launch {
            store.machines.collect { machines ->
                _state.update { it.copy(machines = machines) }
            }
        }
        viewModelScope.launch {
            store.lastSelection.collect { selection ->
                _state.update {
                    it.copy(
                        lastProjectPath = selection.projectPath,
                        lastBackend = selection.backend,
                    )
                }
            }
        }
        viewModelScope.launch {
            store.selected.collectLatest { machine ->
                _state.update {
                    it.copy(
                        selectedMachine = machine,
                        machineInfo = null,
                        adapters = emptyList(),
                        projects = emptyList(),
                        tasks = emptyList(),
                        socketConnected = false,
                        socketMessage = if (machine == null) null else "正在连接",
                        error = null,
                    )
                }
                if (machine == null) return@collectLatest

                launch { refresh(machine) }
                socket.updates(machine).collect { update ->
                    if (_state.value.selectedMachine?.id == machine.id) {
                        onSocketUpdate(update)
                    }
                }
            }
        }
    }

    fun connectWithToken(address: String, token: String) {
        runBusy {
            val baseUrl = normalizeBaseUrl(address)
            store.save(
                SavedMachine(
                    id = "",
                    name = URI(baseUrl).host.orEmpty().ifBlank { baseUrl },
                    baseUrl = baseUrl,
                    token = token,
                ),
            )
        }
    }

    fun connectWithPairLink(link: String) {
        runBusy {
            store.save(parsePairLink(link))
        }
    }

    fun pair(address: String, code: String) {
        runBusy {
            val baseUrl = normalizeBaseUrl(address)
            val response = api.pair(baseUrl, code.trim())
            store.save(
                SavedMachine(
                    id = "",
                    name = response.machine.name,
                    baseUrl = baseUrl,
                    token = response.token,
                ),
            )
        }
    }

    fun selectMachine(id: String) {
        viewModelScope.launch {
            runCatching { store.select(id) }
                .onFailure { reportError(it) }
        }
    }

    fun removeMachine(id: String) {
        viewModelScope.launch {
            runCatching { store.remove(id) }
                .onFailure { reportError(it) }
        }
    }

    fun refresh() {
        val machine = _state.value.selectedMachine ?: return
        viewModelScope.launch { refresh(machine) }
    }

    private suspend fun refresh(machine: SavedMachine) {
        _state.update { it.copy(refreshing = true, error = null) }
        try {
            runCatching { api.machine(machine) }
                .onSuccess { info ->
                    _state.update {
                        it.copy(machineInfo = info, adapters = info.adapters)
                    }
                }
                .onFailure { reportError(it) }
            runCatching { api.tasks(machine) }
                .onSuccess { tasks ->
                    _state.update { it.copy(tasks = tasks.sortedByDescending(TaskSummary::updatedAt)) }
                }
                .onFailure { reportError(it) }
            runCatching { api.projects(machine) }
                .onSuccess { projects -> _state.update { it.copy(projects = projects) } }
                .onFailure { reportError(it) }
        } finally {
            _state.update { it.copy(refreshing = false) }
        }
    }

    fun setFilter(filter: String) {
        _state.update { it.copy(filter = filter) }
    }

    /** 打开空白会话：直接进入聊天页，发送第一条内容时创建任务。 */
    fun openDraft() {
        chatJob?.cancel()
        val current = _state.value
        _chat.value = ChatUiState(
            isDraft = true,
            projectPath = current.lastProjectPath
                .ifBlank { current.projects.firstOrNull()?.path.orEmpty() },
            backend = current.lastBackend.ifBlank { defaultBackendId(current.adapters) },
        )
    }

    /** 草稿状态下切换项目或后端，并记住本次选择。 */
    fun updateDraftSelection(projectPath: String, backend: String) {
        if (!_chat.value.isDraft) return
        _chat.update { it.copy(projectPath = projectPath, backend = backend) }
        _state.update { it.copy(lastProjectPath = projectPath, lastBackend = backend) }
        viewModelScope.launch {
            runCatching { store.saveLastSelection(projectPath, backend) }
        }
    }

    fun sendMessage(text: String) {
        if (text.isBlank() || _chat.value.actionPending || _chat.value.uploading) return
        val outgoing = composeOutgoing(text)
        if (_chat.value.isDraft) {
            createDraftTask(outgoing)
        } else {
            sendPrompt(outgoing)
        }
    }

    private fun createDraftTask(prompt: String) {
        val machine = _state.value.selectedMachine ?: return
        val draft = _chat.value
        if (draft.projectPath.isBlank()) {
            _chat.update { it.copy(error = "请选择项目") }
            return
        }
        if (draft.backend.isBlank()) {
            _chat.update { it.copy(error = "请选择执行后端") }
            return
        }
        viewModelScope.launch {
            _chat.update { it.copy(actionPending = true, error = null) }
            try {
                val task = api.createTask(
                    machine,
                    CreateTaskInput(
                        projectPath = draft.projectPath,
                        prompt = prompt,
                        backend = draft.backend,
                    ),
                )
                upsertTask(task)
                rememberSelection(draft.projectPath, draft.backend)
                _chat.update {
                    it.copy(
                        isDraft = false,
                        taskId = task.id,
                        task = task,
                        projectPath = task.projectPath ?: draft.projectPath,
                        backend = task.backend,
                        attachments = emptyList(),
                    )
                }
                chatJob?.cancel()
                chatJob = viewModelScope.launch { loadChat(task.id) }
            } catch (error: Throwable) {
                _chat.update { it.copy(error = error.userMessage()) }
            } finally {
                _chat.update { it.copy(actionPending = false) }
            }
        }
    }

    fun openTask(taskId: String) {
        chatJob?.cancel()
        val summary = _state.value.tasks.firstOrNull { it.id == taskId }
        _chat.value = ChatUiState(
            taskId = taskId,
            task = summary,
            projectPath = summary?.projectPath.orEmpty(),
            backend = summary?.backend.orEmpty(),
            loading = true,
        )
        chatJob = viewModelScope.launch { loadChat(taskId) }
    }

    fun closeTask() {
        chatJob?.cancel()
        _chat.value = ChatUiState()
    }

    /** 选择本地文件后上传到守护进程，附件以服务器路径随消息发送。 */
    fun uploadAttachment(uri: Uri) {
        val machine = _state.value.selectedMachine ?: return
        if (_chat.value.uploading) return
        viewModelScope.launch {
            _chat.update { it.copy(uploading = true, error = null) }
            try {
                val (name, bytes, mime) = withContext(Dispatchers.IO) { readUpload(uri) }
                if (bytes.size > MAX_UPLOAD_BYTES) {
                    throw IllegalStateException("文件超过 25MB 限制")
                }
                val uploaded = api.upload(machine, name, bytes, mime)
                _chat.update { it.copy(attachments = it.attachments + uploaded) }
            } catch (error: Throwable) {
                _chat.update { it.copy(error = error.userMessage()) }
            } finally {
                _chat.update { it.copy(uploading = false) }
            }
        }
    }

    fun removeAttachment(path: String) {
        _chat.update {
            it.copy(attachments = it.attachments.filterNot { file -> file.path == path })
        }
    }

    private fun readUpload(uri: Uri): Triple<String, ByteArray, String?> {
        val resolver = getApplication<Application>().contentResolver
        var name = "file"
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                cursor.getString(0)?.let { name = it }
            }
        }
        val mime = resolver.getType(uri)
        val bytes = resolver.openInputStream(uri)?.use { it.readBytes() }
            ?: throw IllegalStateException("无法读取文件")
        return Triple(name, bytes, mime)
    }

    private fun composeOutgoing(text: String): String {
        val attachments = _chat.value.attachments
        if (attachments.isEmpty()) return text
        val lines = attachments.joinToString("\n") { "- ${it.path}" }
        return "$text\n\n附件文件：\n$lines"
    }

    private suspend fun loadChat(taskId: String) {
        val machine = _state.value.selectedMachine ?: return
        _chat.update { it.copy(loading = true, error = null) }
        try {
            val detail: TaskDetail = api.taskDetail(machine, taskId)
            if (_chat.value.taskId == taskId) {
                val projectPath = detail.task.projectPath ?: _chat.value.projectPath
                _chat.update {
                    it.copy(
                        task = detail.task,
                        events = mergeEvents(detail.events),
                        projectPath = projectPath,
                        backend = detail.task.backend,
                        loading = false,
                    )
                }
                rememberSelection(projectPath, detail.task.backend)
            }
        } catch (error: Throwable) {
            if (_chat.value.taskId == taskId) {
                _chat.update { it.copy(loading = false, error = error.userMessage()) }
            }
        }
    }

    private fun sendPrompt(text: String) {
        val taskId = _chat.value.taskId ?: return
        val machine = _state.value.selectedMachine ?: return
        if (text.isBlank() || _chat.value.actionPending) return
        runChatAction {
            api.sendPrompt(machine, taskId, text.trim())
            _chat.update { it.copy(attachments = emptyList()) }
        }
    }

    private fun rememberSelection(projectPath: String, backend: String) {
        if (projectPath.isBlank() || backend.isBlank()) return
        _state.update { it.copy(lastProjectPath = projectPath, lastBackend = backend) }
        viewModelScope.launch {
            runCatching { store.saveLastSelection(projectPath, backend) }
        }
    }

    fun cancelCurrentTask() {
        val taskId = _chat.value.taskId ?: return
        val machine = _state.value.selectedMachine ?: return
        runChatAction {
            api.cancelTask(machine, taskId)
            refreshChat(taskId)
        }
    }

    fun approve(requestId: String, approve: Boolean) {
        val taskId = _chat.value.taskId ?: return
        val machine = _state.value.selectedMachine ?: return
        runChatAction {
            api.approve(machine, taskId, requestId, approve)
            refreshChat(taskId)
        }
    }

    private suspend fun refreshChat(taskId: String) {
        runCatching { api.taskDetail(_state.value.selectedMachine ?: return, taskId) }
            .onSuccess { detail ->
                if (_chat.value.taskId == taskId) {
                    _chat.update {
                        it.copy(task = detail.task, events = mergeEvents(detail.events))
                    }
                }
            }
    }

    private fun runBusy(block: suspend () -> Unit) {
        if (_state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = true, error = null) }
            try {
                block()
            } catch (error: Throwable) {
                reportError(error)
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    private fun runChatAction(block: suspend () -> Unit) {
        viewModelScope.launch {
            _chat.update { it.copy(actionPending = true, error = null) }
            try {
                block()
            } catch (error: Throwable) {
                _chat.update { it.copy(error = error.userMessage()) }
            } finally {
                _chat.update { it.copy(actionPending = false) }
            }
        }
    }

    private fun onSocketUpdate(update: SocketUpdate) {
        when (update) {
            SocketUpdate.Connected -> {
                _state.update {
                    it.copy(socketConnected = true, socketMessage = null)
                }
                // 连接建立后与机器同步一次历史任务，确保桌面端已删除的会话不再残留。
                _state.value.selectedMachine?.let { machine ->
                    viewModelScope.launch { refresh(machine) }
                }
            }
            is SocketUpdate.Disconnected -> _state.update {
                it.copy(socketConnected = false, socketMessage = update.message ?: "正在重连")
            }
            is SocketUpdate.Hello -> _state.update {
                it.copy(machineInfo = update.machine)
            }
            is SocketUpdate.Adapters -> _state.update { it.copy(adapters = update.adapters) }
            is SocketUpdate.Task -> {
                upsertTask(update.task)
                if (_chat.value.taskId == update.task.id) {
                    _chat.update { it.copy(task = update.task) }
                }
            }
            is SocketUpdate.Event -> {
                if (update.event is TaskEvent.Status) {
                    _state.update { current ->
                        current.copy(
                            tasks = current.tasks.map { task ->
                                if (task.id == update.taskId) {
                                    task.copy(status = update.event.status, updatedAt = update.event.ts)
                                } else {
                                    task
                                }
                            },
                        )
                    }
                }
                if (_chat.value.taskId == update.taskId) {
                    _chat.update { it.copy(events = mergeEvent(it.events, update.event)) }
                }
            }
        }
    }

    private fun upsertTask(task: TaskSummary) {
        _state.update { current ->
            val tasks = current.tasks.filterNot { it.id == task.id } + task
            current.copy(tasks = tasks.sortedByDescending(TaskSummary::updatedAt))
        }
    }

    private fun reportError(error: Throwable) {
        _state.update { it.copy(error = error.userMessage()) }
    }

    fun clearError() {
        _state.update { it.copy(error = null) }
    }

    override fun onCleared() {
        chatJob?.cancel()
        super.onCleared()
    }
}

fun TaskSummary.isTerminal(): Boolean = status in TERMINAL_STATUSES

private fun defaultBackendId(adapters: List<AdapterInfo>): String {
    val available = adapters
        .filter { it.available && it.id != "desktop-read" }
        .map { it.id }
    return if ("acp" in available) "acp" else available.firstOrNull() ?: "acp"
}

private fun Throwable.userMessage(): String = message?.takeIf { it.isNotBlank() } ?: "操作失败"

private fun mergeEvents(events: List<TaskEvent>): List<TaskEvent> =
    events.fold(emptyList(), ::mergeEvent)

private fun mergeEvent(events: List<TaskEvent>, event: TaskEvent): List<TaskEvent> {
    val result = events.toMutableList()
    val existingIndex = when (event) {
        is TaskEvent.Message -> event.replaceKey?.let { key ->
            result.indexOfLast { it is TaskEvent.Message && it.replaceKey == key }
        } ?: -1
        is TaskEvent.ToolCall -> result.indexOfLast { it is TaskEvent.ToolCall && it.id == event.id }
        is TaskEvent.Permission -> result.indexOfLast {
            it is TaskEvent.Permission && it.requestId == event.requestId
        }
        else -> -1
    }
    if (existingIndex >= 0) result[existingIndex] = event else result += event
    return result
}
