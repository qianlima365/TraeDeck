import Foundation
import Combine

struct ChatState {
    var taskID: String?
    var task: TaskSummary?
    var events: [TaskEvent] = []
    var isDraft = false
    var projectPath = ""
    var backend = ""
    var attachments: [UploadedFile] = []
    var uploading = false
    var loading = false
    var actionPending = false
    var error: String?
}

@MainActor
final class AppState: ObservableObject {
    @Published var machines: [SavedMachine] = []
    @Published var selectedMachine: SavedMachine?
    @Published var machineInfo: MachineInfo?
    @Published var adapters: [AdapterInfo] = []
    @Published var projects: [ProjectInfo] = []
    @Published var tasks: [TaskSummary] = []
    @Published var filter = "all"
    @Published var socketConnected = false
    @Published var socketMessage: String?
    @Published var busy = false
    @Published var refreshing = false
    @Published var error: String?
    @Published var chat = ChatState()
    @Published var lastProjectPath = ""
    @Published var lastBackend = ""

    private let store = MachineStore()
    private let api = APIClient()
    private let socket = SocketClient()
    private var cancellables = Set<AnyCancellable>()
    private var socketTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var chatTask: Task<Void, Never>?

    init() {
        machines = store.machines
        selectedMachine = store.selected
        lastProjectPath = store.lastProjectPath
        lastBackend = store.lastBackend
        store.$machines
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.machines = $0 }
            .store(in: &cancellables)
        store.$selected
            .receive(on: DispatchQueue.main)
            .sink { [weak self] machine in self?.selectedDidChange(machine) }
            .store(in: &cancellables)
    }

    func connectWithToken(address: String, token: String) {
        runBusy { [weak self] in
            try self?.store.save(baseURL: address, token: token)
        }
    }

    func connectWithPairLink(_ link: String) {
        runBusy { [weak self] in
            let machine = try parsePairLink(link)
            try self?.store.save(baseURL: machine.baseURL, token: machine.token, name: machine.name)
        }
    }

    func pair(address: String, code: String) {
        runBusy { [weak self] in
            guard let self else { return }
            let response = try await self.api.pair(baseURL: address, code: code)
            try self.store.save(baseURL: address, token: response.token, name: response.machine.name)
        }
    }

    func selectMachine(_ id: String) {
        store.select(id)
    }

    func removeMachine(_ id: String) {
        store.remove(id)
    }

    func refresh() {
        guard let machine = selectedMachine else { return }
        refreshTask?.cancel()
        refreshTask = Task { await refresh(machine) }
    }

    /// 打开空白会话：直接进入聊天页，发送第一条内容时创建任务。
    func openDraft() {
        chatTask?.cancel()
        let project = lastProjectPath.isEmpty ? (projects.first?.path ?? "") : lastProjectPath
        let backend = backendAvailable(lastBackend) ? lastBackend : defaultBackend()
        chat = ChatState(isDraft: true, projectPath: project, backend: backend)
    }

    /// 草稿状态下切换项目或后端，并记住本次选择。
    func updateDraftSelection(projectPath: String, backend: String) {
        guard chat.isDraft else { return }
        chat.projectPath = projectPath
        chat.backend = backend
        rememberSelection(projectPath: projectPath, backend: backend)
    }

    func sendMessage(_ text: String) {
        guard !chat.uploading else { return }
        let outgoing = composeOutgoing(text)
        if chat.isDraft {
            createDraftTask(prompt: outgoing)
        } else {
            sendPrompt(outgoing)
        }
    }

    func openTask(_ taskID: String) {
        chatTask?.cancel()
        let summary = tasks.first { $0.id == taskID }
        chat = ChatState(
            taskID: taskID,
            task: summary,
            projectPath: summary?.projectPath ?? "",
            backend: summary?.backend ?? "",
            loading: true
        )
        chatTask = Task { await loadTask(taskID) }
    }

    func closeTask() {
        chatTask?.cancel()
        chat = ChatState()
    }

    /// 选择本地文件后逐个上传到守护进程，附件以服务器路径随消息发送。
    func attachFiles(_ urls: [URL]) {
        guard let machine = selectedMachine, !urls.isEmpty, !chat.uploading else { return }
        Task {
            chat.uploading = true
            for url in urls {
                do {
                    let file = try await upload(url, machine: machine)
                    chat.attachments.append(file)
                } catch {
                    chat.error = error.localizedDescription
                }
            }
            chat.uploading = false
        }
    }

    func removeAttachment(_ path: String) {
        chat.attachments.removeAll { $0.path == path }
    }

    private func upload(_ url: URL, machine: SavedMachine) async throws -> UploadedFile {
        let scoped = url.startAccessingSecurityScopedResource()
        defer {
            if scoped { url.stopAccessingSecurityScopedResource() }
        }
        let loaded = try? await Task.detached(priority: .userInitiated) {
            try Data(contentsOf: url)
        }.value
        guard let data = loaded else {
            throw UploadError.unreadable
        }
        guard data.count <= 25 * 1024 * 1024 else {
            throw UploadError.tooLarge
        }
        let name = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
        return try await api.upload(machine, fileName: name, data: data, mime: nil)
    }

    private func composeOutgoing(_ text: String) -> String {
        guard !chat.attachments.isEmpty else { return text }
        let list = chat.attachments.map { "- \($0.path)" }.joined(separator: "\n")
        return "\(text)\n\n附件文件：\n\(list)"
    }

    private func createDraftTask(prompt: String) {
        guard let machine = selectedMachine, !chat.actionPending else { return }
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !chat.projectPath.isEmpty else {
            chat.error = "请选择项目"
            return
        }
        guard !chat.backend.isEmpty else {
            chat.error = "请选择执行后端"
            return
        }

        let projectPath = chat.projectPath
        let backend = chat.backend
        Task {
            chat.actionPending = true
            chat.error = nil
            do {
                let task = try await api.createTask(
                    machine,
                    input: CreateTaskInput(
                        projectPath: projectPath,
                        prompt: trimmed,
                        title: nil,
                        backend: backend
                    )
                )
                upsertTask(task)
                rememberSelection(projectPath: projectPath, backend: backend)
                chat.isDraft = false
                chat.taskID = task.id
                chat.task = task
                chat.projectPath = task.projectPath ?? projectPath
                chat.backend = task.backend
                chat.attachments = []
                chat.actionPending = false
                await loadTask(task.id)
            } catch {
                chat.actionPending = false
                chat.error = error.localizedDescription
            }
        }
    }

    private func rememberSelection(projectPath: String, backend: String) {
        guard !projectPath.isEmpty, !backend.isEmpty else { return }
        lastProjectPath = projectPath
        lastBackend = backend
        store.saveLastSelection(projectPath: projectPath, backend: backend)
    }

    private func backendAvailable(_ id: String) -> Bool {
        adapters.contains { $0.id == id && $0.available && id != "desktop-read" }
    }

    private func defaultBackend() -> String {
        let available = adapters
            .filter { $0.available && $0.id != "desktop-read" }
            .map(\.id)
        return available.contains("acp") ? "acp" : (available.first ?? "acp")
    }

    func sendPrompt(_ text: String) {
        guard let taskID = chat.taskID, let machine = selectedMachine, !text.isEmpty, !chat.actionPending else { return }
        Task {
            chat.actionPending = true
            chat.error = nil
            do {
                try await api.sendPrompt(machine, taskID: taskID, text: text)
                chat.attachments = []
            } catch {
                chat.error = error.localizedDescription
            }
            chat.actionPending = false
        }
    }

    func cancelCurrentTask() {
        guard let taskID = chat.taskID, let machine = selectedMachine else { return }
        Task {
            chat.actionPending = true
            do {
                try await api.cancelTask(machine, taskID: taskID)
                await loadTask(taskID)
            } catch {
                chat.error = error.localizedDescription
            }
            chat.actionPending = false
        }
    }

    func approve(requestID: String, approve: Bool) {
        guard let taskID = chat.taskID, let machine = selectedMachine else { return }
        Task {
            chat.actionPending = true
            do {
                try await api.approve(machine, taskID: taskID, requestID: requestID, approve: approve)
                await loadTask(taskID)
            } catch {
                chat.error = error.localizedDescription
            }
            chat.actionPending = false
        }
    }

    private func selectedDidChange(_ machine: SavedMachine?) {
        selectedMachine = machine
        machineInfo = nil
        adapters = []
        projects = []
        tasks = []
        socketConnected = false
        socketMessage = machine == nil ? nil : "正在连接"
        error = nil
        chat = ChatState()
        socketTask?.cancel()
        refreshTask?.cancel()

        guard let machine else { return }
        refreshTask = Task { await refresh(machine) }
        socketTask = Task { await consumeSocket(machine) }
    }

    private func consumeSocket(_ machine: SavedMachine) async {
        for await update in socket.updates(for: machine) {
            guard selectedMachine?.id == machine.id else { return }
            handle(update)
        }
    }

    private func refresh(_ machine: SavedMachine) async {
        refreshing = true
        error = nil
        defer { refreshing = false }

        async let infoResult = run { try await api.machine(machine) }
        async let tasksResult = run { try await api.tasks(machine) }
        async let projectsResult = run { try await api.projects(machine) }
        let (info, tasks, projects) = await (infoResult, tasksResult, projectsResult)

        switch info {
        case let .success(value):
            machineInfo = value
            adapters = value.adapters ?? adapters
        case let .failure(value):
            reportError(value)
        }
        switch tasks {
        case let .success(value):
            self.tasks = value.sorted { $0.updatedAt > $1.updatedAt }
        case let .failure(value):
            reportError(value)
        }
        switch projects {
        case let .success(value):
            self.projects = value
        case let .failure(value):
            reportError(value)
        }
    }

    private func loadTask(_ taskID: String) async {
        guard let machine = selectedMachine else { return }
        chat.loading = true
        chat.error = nil
        do {
            let detail = try await api.taskDetail(machine, taskID: taskID)
            guard chat.taskID == taskID else { return }
            chat.task = detail.task
            chat.events = mergeEvents(detail.events)
            chat.projectPath = detail.task.projectPath ?? chat.projectPath
            chat.backend = detail.task.backend
            chat.loading = false
            rememberSelection(projectPath: chat.projectPath, backend: detail.task.backend)
        } catch {
            guard chat.taskID == taskID else { return }
            chat.loading = false
            chat.error = error.localizedDescription
        }
    }

    private func handle(_ update: SocketUpdate) {
        switch update {
        case .connected:
            socketConnected = true
            socketMessage = nil
            if let machine = selectedMachine {
                refreshTask?.cancel()
                refreshTask = Task { await refresh(machine) }
            }
        case let .disconnected(message):
            socketConnected = false
            socketMessage = message ?? "正在重连"
        case let .hello(machine):
            machineInfo = machine
        case let .adapters(adapters):
            self.adapters = adapters
        case let .task(task):
            upsertTask(task)
            if chat.taskID == task.id { chat.task = task }
        case let .event(taskID, event):
            if event.type == "status", let status = event.status {
                tasks = tasks.map { task in
                    task.id == taskID ? TaskSummary(
                        id: task.id,
                        title: task.title,
                        source: task.source,
                        backend: task.backend,
                        status: status,
                        projectPath: task.projectPath,
                        sessionId: task.sessionId,
                        taskId: task.taskId,
                        startedAt: task.startedAt,
                        updatedAt: event.ts ?? task.updatedAt,
                        lastText: task.lastText,
                        error: task.error,
                        experimental: task.experimental
                    ) : task
                }.sorted { $0.updatedAt > $1.updatedAt }
            }
            if chat.taskID == taskID {
                chat.events = mergeEvent(chat.events, event)
                if event.type == "status", let status = event.status, var task = chat.task {
                    task.status = status
                    task.updatedAt = event.ts ?? task.updatedAt
                    chat.task = task
                }
            }
        }
    }

    private func runBusy(_ block: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            do {
                try await block()
            } catch {
                reportError(error)
            }
            busy = false
        }
    }

    private func run<T>(_ block: () async throws -> T) async -> Result<T, Error> {
        do {
            return .success(try await block())
        } catch {
            return .failure(error)
        }
    }

    private func upsertTask(_ task: TaskSummary) {
        var items = tasks.filter { $0.id != task.id }
        items.append(task)
        tasks = items.sorted { $0.updatedAt > $1.updatedAt }
    }

    private func reportError(_ error: Error) {
        self.error = error.localizedDescription
    }

    private func mergeEvents(_ events: [TaskEvent]) -> [TaskEvent] {
        events.reduce(into: []) { result, event in
            result = mergeEvent(result, event)
        }
    }

    private func mergeEvent(_ events: [TaskEvent], _ event: TaskEvent) -> [TaskEvent] {
        var result = events
        var index: Int?
        switch event.type {
        case "message":
            if let replaceKey = event.replaceKey, !replaceKey.isEmpty {
                index = result.lastIndex { $0.type == "message" && $0.replaceKey == replaceKey }
            }
        case "tool_call":
            if let eventID = event.eventID, !eventID.isEmpty {
                index = result.lastIndex { $0.type == "tool_call" && $0.eventID == eventID }
            } else {
                index = result.lastIndex { $0.type == "tool_call" && $0.name == event.name }
            }
        case "permission":
            index = result.lastIndex { $0.type == "permission" && $0.requestId == event.requestId }
        default:
            break
        }
        if let index {
            result[index] = event
        } else {
            result.append(event)
        }
        return result
    }
}

private enum UploadError: LocalizedError {
    case unreadable
    case tooLarge

    var errorDescription: String? {
        switch self {
        case .unreadable: return "无法读取文件"
        case .tooLarge: return "文件超过 25MB 限制"
        }
    }
}
