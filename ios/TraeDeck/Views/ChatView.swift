import SwiftUI
import UniformTypeIdentifiers

struct ChatView: View {
    let taskID: String?
    @EnvironmentObject private var state: AppState
    @State private var input = ""
    @State private var bottomID = "bottom"
    @State private var showFileImporter = false

    private var chat: ChatState { state.chat }
    private var task: TaskSummary? { chat.task }

    private var canSend: Bool {
        guard !input.isEmpty, !chat.actionPending, !chat.uploading else { return false }
        if chat.isDraft {
            return !chat.projectPath.isEmpty && !chat.backend.isEmpty
        }
        guard let task else { return false }
        return !TaskStatusHelper.terminal.contains(task.status)
    }

    private var inputEnabled: Bool {
        if chat.isDraft { return true }
        guard let task else { return false }
        return !TaskStatusHelper.terminal.contains(task.status)
    }

    private var projectName: String {
        state.projects.first { $0.path == chat.projectPath }?.name
            ?? chat.projectPath.split(separator: "/").last.map(String.init)
            ?? "未选择"
    }

    var body: some View {
        VStack(spacing: 0) {
            if chat.loading {
                ProgressView("加载会话…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if chat.events.isEmpty {
                ContentUnavailableView(
                    chat.isDraft ? "输入任务内容开始新会话" : "暂无会话记录",
                    systemImage: "bubble.left"
                )
            } else {
                eventList
            }

            if let error = chat.error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .padding(.horizontal)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.08))
            }

            VStack(alignment: .leading, spacing: 8) {
                if !chat.attachments.isEmpty || chat.uploading {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(chat.attachments) { file in
                                Button {
                                    state.removeAttachment(file.path)
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(file.name)
                                            .font(.caption)
                                            .lineLimit(1)
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color(.secondarySystemBackground))
                                    .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                            if chat.uploading {
                                Text("上传中…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                TextField(
                    chat.isDraft ? "输入任务内容…" : "继续对话…",
                    text: $input,
                    axis: .vertical
                )
                .lineLimit(1...6)
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
                .frame(minHeight: 96)
                .background(Color(.secondarySystemBackground))
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .disabled(!inputEnabled)

                HStack(spacing: 6) {
                    Button {
                        showFileImporter = true
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 14, weight: .medium))
                    }
                    .disabled(!inputEnabled || chat.uploading)

                    Menu {
                        if state.projects.isEmpty {
                            Text("暂无可选项目")
                        }
                        ForEach(state.projects) { project in
                            Button(project.name) {
                                state.updateDraftSelection(
                                    projectPath: project.path,
                                    backend: chat.backend
                                )
                            }
                        }
                    } label: {
                        toolChip("folder", projectName)
                    }
                    .disabled(!chat.isDraft)

                    Menu {
                        ForEach(backendOptions(state.adapters)) { option in
                            Button(option.label) {
                                state.updateDraftSelection(
                                    projectPath: chat.projectPath,
                                    backend: option.id
                                )
                            }
                            .disabled(!option.enabled)
                        }
                    } label: {
                        toolChip("cpu", chat.backend.isEmpty ? "未选择" : chat.backend)
                    }
                    .disabled(!chat.isDraft)

                    Spacer()

                    Button {
                        state.sendMessage(input)
                        input = ""
                    } label: {
                        Image(systemName: "paperplane.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .disabled(!canSend)
                }
            }
            .padding(12)
            .background(.bar)
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.data, .item],
            allowsMultipleSelection: true
        ) { result in
            if case let .success(urls) = result {
                state.attachFiles(urls)
            }
        }
        .navigationTitle(task?.title ?? (chat.isDraft ? "新任务" : "会话"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let task, !TaskStatusHelper.terminal.contains(task.status) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("中止") {
                        state.cancelCurrentTask()
                    }
                    .disabled(chat.actionPending)
                }
            }
        }
        .task {
            if let taskID, state.chat.taskID != taskID {
                state.openTask(taskID)
            }
        }
        .onChange(of: state.projects) { _, projects in
            if chat.isDraft, chat.projectPath.isEmpty, let first = projects.first {
                state.updateDraftSelection(projectPath: first.path, backend: chat.backend)
            }
        }
        .onDisappear {
            state.closeTask()
        }
    }

    private func toolChip(_ icon: String, _ value: String) -> some View {
        HStack(spacing: 3) {
            Image(systemName: icon)
                .font(.system(size: 10))
            Text(value)
                .font(.caption)
                .lineLimit(1)
            Image(systemName: "chevron.down")
                .font(.system(size: 8))
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 5)
        .padding(.vertical, 4)
    }

    private var eventList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 10) {
                    ForEach(chat.events) { event in
                        EventRow(
                            event: event,
                            actionPending: chat.actionPending,
                            onApprove: { requestID, approve in
                                state.approve(requestID: requestID, approve: approve)
                            },
                            onSuggestion: { input = $0 }
                        )
                    }
                    Color.clear.frame(height: 1).id(bottomID)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
            }
            .onChange(of: chat.events.count) { _, _ in
                withAnimation { proxy.scrollTo(bottomID, anchor: .bottom) }
            }
            .onChange(of: chat.events.last?.id) { _, _ in
                withAnimation { proxy.scrollTo(bottomID, anchor: .bottom) }
            }
        }
    }
}

private struct EventRow: View {
    let event: TaskEvent
    let actionPending: Bool
    let onApprove: (String, Bool) -> Void
    let onSuggestion: (String) -> Void

    var body: some View {
        switch event.type {
        case "message":
            MessageBubble(event: event, onSuggestion: onSuggestion)
        case "thought":
            Card(background: Color(.secondarySystemBackground)) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("思考").font(.caption).foregroundStyle(.secondary)
                    Text(event.text ?? "")
                        .font(.callout)
                        .italic()
                }
            }
        case "tool_call":
            ToolCallCard(event: event)
        case "plan":
            PlanCard(event: event)
        case "permission":
            PermissionCard(event: event, actionPending: actionPending, onApprove: onApprove)
        case "usage":
            Text("Token：输入 \(Int(event.inputTokens ?? 0)) · 输出 \(Int(event.outputTokens ?? 0)) · 总计 \(Int(event.totalTokens ?? 0))")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        case "error":
            Card(background: Color.red.opacity(0.12)) {
                Text(event.message ?? "")
                    .foregroundStyle(.red)
            }
        default:
            EmptyView()
        }
    }
}

private struct MessageBubble: View {
    let event: TaskEvent
    let onSuggestion: (String) -> Void
    private var isUser: Bool { event.role == "user" }

    private var metaText: String? {
        var parts: [String] = []
        if let cost = event.cost, !cost.isEmpty { parts.append("消耗 \(cost)") }
        if let progress = event.progress, !progress.isEmpty { parts.append(progress) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        HStack {
            if isUser { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 4) {
                Text(isUser ? "你" : "TRAE")
                    .font(.caption)
                    .foregroundStyle(isUser ? .white.opacity(0.8) : .secondary)
                if isUser {
                    Text(event.text ?? "")
                        .foregroundStyle(.white)
                } else {
                    MarkdownText(markdown: event.text ?? "")
                    if let metaText {
                        Text(metaText)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if let suggestions = event.suggestions, !suggestions.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(suggestions, id: \.self) { suggestion in
                                Button {
                                    onSuggestion(suggestion)
                                } label: {
                                    Text(suggestion)
                                        .font(.footnote)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 7)
                                        .background(Color(.systemBackground))
                                        .clipShape(Capsule())
                                        .overlay(
                                            Capsule().stroke(Color.secondary.opacity(0.3), lineWidth: 1)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.top, 4)
                    }
                }
            }
            .padding(12)
            .background(isUser ? Color.accentColor : Color(.secondarySystemBackground))
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            if !isUser { Spacer(minLength: 28) }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }
}

private struct MarkdownText: View {
    let markdown: String

    var body: some View {
        let blocks = Self.parse(markdown)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks.indices, id: \.self) { index in
                blockView(blocks[index])
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private enum Block {
        case paragraph(String)
        case heading(Int, String)
        case bullet(Int, String)
        case numbered(String, String)
        case quote(String)
        case code(String)
        case table([[String]])
        case divider
    }

    @ViewBuilder
    private func blockView(_ block: Block) -> some View {
        switch block {
        case .paragraph(let text):
            Text(inline(text))
                .fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            Text(inline(text))
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, 2)
        case .bullet(let level, let text):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("•")
                    .foregroundStyle(.secondary)
                Text(inline(text))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(level) * 14)
        case .numbered(let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(marker).")
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                Text(inline(text))
                    .fixedSize(horizontal: false, vertical: true)
            }
        case .quote(let text):
            HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(Color.secondary.opacity(0.35))
                    .frame(width: 3)
                Text(inline(text))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        case .code(let code):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.footnote, design: .monospaced))
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Color(.tertiarySystemBackground))
            .clipShape(RoundedRectangle(cornerRadius: 8))
        case .table(let rows):
            VStack(spacing: 0) {
                ForEach(rows.indices, id: \.self) { rowIndex in
                    let row = rows[rowIndex]
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(row.indices, id: \.self) { cellIndex in
                            Text(inline(row[cellIndex]))
                                .font(rowIndex == 0 ? .caption.bold() : .caption)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 5)
                        }
                    }
                    .background(rowIndex == 0 ? Color(.tertiarySystemBackground) : Color.clear)
                    if rowIndex < rows.count - 1 {
                        Divider()
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color.secondary.opacity(0.25), lineWidth: 1)
            )
        case .divider:
            Divider()
        }
    }

    private func inline(_ text: String) -> AttributedString {
        guard var value = try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) else {
            return AttributedString(text)
        }

        let codeRanges = value.runs.compactMap { run -> Range<AttributedString.Index>? in
            guard let intent = run.inlinePresentationIntent, intent.contains(.code) else { return nil }
            return run.range
        }
        for range in codeRanges {
            value[range].font = .system(.body, design: .monospaced)
        }
        return value
    }

    private static func parse(_ markdown: String) -> [Block] {
        var blocks: [Block] = []
        var paragraph: [String] = []
        var codeLines: [String] = []
        var tableRows: [[String]] = []
        var inCode = false

        func flushParagraph() {
            let text = paragraph.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { blocks.append(.paragraph(text)) }
            paragraph.removeAll()
        }

        func flushTable() {
            if !tableRows.isEmpty {
                blocks.append(.table(tableRows))
                tableRows.removeAll()
            }
        }

        let lines = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .components(separatedBy: "\n")

        for rawLine in lines {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("```") {
                if inCode {
                    blocks.append(.code(codeLines.joined(separator: "\n")))
                    codeLines.removeAll()
                    inCode = false
                } else {
                    flushParagraph()
                    flushTable()
                    inCode = true
                }
                continue
            }

            if inCode {
                codeLines.append(rawLine)
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
                flushTable()
                continue
            }

            if trimmed.hasPrefix("|") && trimmed.hasSuffix("|") && trimmed.count > 2 {
                flushParagraph()
                let cells = trimmed
                    .dropFirst()
                    .dropLast()
                    .split(separator: "|", omittingEmptySubsequences: false)
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                let isDivider = cells.allSatisfy { cell in
                    cell.range(of: "^:?-{2,}:?$", options: .regularExpression) != nil
                }
                if !isDivider {
                    tableRows.append(cells)
                }
                continue
            } else {
                flushTable()
            }

            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                flushParagraph()
                blocks.append(.divider)
                continue
            }

            let hashes = trimmed.prefix(while: { $0 == "#" }).count
            if hashes > 0, hashes <= 6,
               trimmed.dropFirst(hashes).hasPrefix(" ") {
                flushParagraph()
                blocks.append(.heading(hashes, String(trimmed.dropFirst(hashes + 1))))
                continue
            }

            if trimmed.hasPrefix(">") {
                flushParagraph()
                let text = String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)
                blocks.append(.quote(text))
                continue
            }

            let indent = rawLine.prefix(while: { $0 == " " || $0 == "\t" }).count / 2
            if let bulletText = listItemText(trimmed) {
                flushParagraph()
                blocks.append(.bullet(indent, bulletText))
                continue
            }

            if let numbered = numberedItem(trimmed) {
                flushParagraph()
                blocks.append(.numbered(numbered.0, numbered.1))
                continue
            }

            paragraph.append(trimmed)
        }

        if inCode, !codeLines.isEmpty {
            blocks.append(.code(codeLines.joined(separator: "\n")))
        }
        flushParagraph()
        flushTable()
        return blocks
    }

    private static func listItemText(_ text: String) -> String? {
        for prefix in ["- ", "* ", "+ ", "• "] where text.hasPrefix(prefix) {
            return String(text.dropFirst(prefix.count))
        }
        return nil
    }

    private static func numberedItem(_ text: String) -> (String, String)? {
        guard let range = text.range(of: "^\\d+[.)]\\s+", options: .regularExpression) else {
            return nil
        }
        let marker = text[range].trimmingCharacters(in: CharacterSet(charactersIn: ".) "))
        return (marker, String(text[range.upperBound...]))
    }
}

private struct ToolCallCard: View {
    let event: TaskEvent
    @State private var expanded = false

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    expanded.toggle()
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(event.name ?? "工具")
                                .font(.headline)
                            Text(toolStatus(event.status ?? ""))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .foregroundStyle(.secondary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if expanded {
                    CodeBlock(title: "输入", text: event.input?.display ?? "无")
                    if let output = event.output, !output.isEmpty {
                        CodeBlock(title: "输出", text: output)
                    }
                    if let diff = event.diff, !diff.isEmpty {
                        CodeBlock(title: "差异", text: diff)
                    }
                }
            }
        }
    }
}

private struct PlanCard: View {
    let event: TaskEvent

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 6) {
                Text("执行计划").font(.headline)
                ForEach(event.items ?? [], id: \.text) { item in
                    HStack(alignment: .top) {
                        Text(planSymbol(item.status))
                            .foregroundStyle(Color.accentColor)
                        Text(item.text)
                    }
                }
            }
        }
    }
}

private struct PermissionCard: View {
    let event: TaskEvent
    let actionPending: Bool
    let onApprove: (String, Bool) -> Void

    var body: some View {
        Card(background: Color.accentColor.opacity(0.12)) {
            VStack(alignment: .leading, spacing: 8) {
                Text("需要审批").font(.caption).foregroundStyle(.secondary)
                Text(event.title ?? "").font(.headline)
                Text(event.kind ?? "").font(.caption).foregroundStyle(.secondary)
                HStack {
                    Spacer()
                    Button("拒绝") {
                        onApprove(event.requestId ?? "", false)
                    }
                    .disabled(actionPending)
                    Button("允许") {
                        onApprove(event.requestId ?? "", true)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(actionPending)
                }
            }
        }
    }
}

private struct Card<Content: View>: View {
    var background: Color = Color(.secondarySystemBackground)
    @ViewBuilder let content: () -> Content

    var body: some View {
        content()
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(background)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

private struct CodeBlock: View {
    let title: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(text)
                .font(.system(.footnote, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(Color(.tertiarySystemBackground))
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }
}

private func toolStatus(_ status: String) -> String {
    switch status {
    case "pending": return "等待"
    case "running": return "执行中"
    case "completed": return "完成"
    case "failed": return "失败"
    case "cancelled": return "已取消"
    default: return status
    }
}

private func planSymbol(_ status: String?) -> String {
    switch status {
    case "completed": return "✓"
    case "in_progress": return "●"
    case "failed": return "×"
    default: return "○"
    }
}

struct BackendOption: Identifiable {
    let id: String
    let label: String
    let enabled: Bool
}

func backendOptions(_ adapters: [AdapterInfo]) -> [BackendOption] {
    if adapters.isEmpty {
        return [
            BackendOption(id: "acp", label: "acp（稳定，推荐）", enabled: true),
            BackendOption(id: "exec", label: "exec（简化，无逐次审批）", enabled: true),
            BackendOption(id: "desktop-read", label: "desktop-read（只读，暂不可用）", enabled: false),
            BackendOption(id: "desktop-extension", label: "desktop-extension（实验）", enabled: true),
            BackendOption(id: "desktop-cdp", label: "desktop-cdp（实验）", enabled: true)
        ]
    }
    return adapters.map { adapter in
        let suffix: String
        if !adapter.available {
            suffix = "（不可用）"
        } else if adapter.capabilities?.experimental == true {
            suffix = "（实验）"
        } else if adapter.id == "acp" {
            suffix = "（稳定，推荐）"
        } else {
            suffix = ""
        }
        return BackendOption(
            id: adapter.id,
            label: "\(adapter.id)\(suffix)",
            enabled: adapter.available && adapter.id != "desktop-read"
        )
    }
}
