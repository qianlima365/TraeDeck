import SwiftUI

private let filters = [
    "all",
    "queued",
    "running",
    "idle",
    "completed",
    "failed",
    "interrupted",
    "cancelled"
]

private enum ChatRoute: Hashable {
    case draft
    case task(String)
}

struct TaskListView: View {
    @EnvironmentObject private var state: AppState
    @State private var route: ChatRoute?

    private var filteredTasks: [TaskSummary] {
        state.tasks.filter { state.filter == "all" || $0.status == state.filter }
    }

    var body: some View {
        List {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(filters, id: \.self) { filter in
                            Button {
                                state.filter = filter
                            } label: {
                                Text(filterTitle(filter))
                                    .font(.callout)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                                    .background(state.filter == filter ? Color.accentColor : Color(.secondarySystemBackground))
                                    .foregroundStyle(state.filter == filter ? .white : .primary)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
            }

            if filteredTasks.isEmpty {
                ContentUnavailableView(
                    state.refreshing ? "正在加载任务" : "还没有任务",
                    systemImage: "tray",
                    description: Text("点击右上角加号新建任务，或切换筛选条件。")
                )
                .listRowBackground(Color.clear)
            } else {
                Section("任务") {
                    ForEach(filteredTasks) { task in
                        Button {
                            state.openTask(task.id)
                            route = .task(task.id)
                        } label: {
                            TaskRow(task: task)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .navigationTitle("任务")
        .navigationDestination(item: $route) { route in
            switch route {
            case .draft:
                ChatView(taskID: nil)
            case let .task(taskID):
                ChatView(taskID: taskID)
            }
        }
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text("任务").font(.headline)
                    Text(state.socketConnected ? "实时" : (state.socketMessage ?? "未连接"))
                        .font(.caption2)
                        .foregroundStyle(state.socketConnected ? Color.accentColor : .secondary)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                if state.refreshing {
                    ProgressView()
                } else {
                    Button {
                        state.refresh()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    state.openDraft()
                    route = .draft
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
    }

    private func filterTitle(_ filter: String) -> String {
        filter == "all" ? "全部 \(state.tasks.count)" : TaskStatusHelper.label(filter)
    }
}

private struct TaskRow: View {
    let task: TaskSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(TaskStatusHelper.label(task.status))
                    .font(.caption)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.12))
                    .foregroundStyle(Color.accentColor)
                    .clipShape(Capsule())
                Text(task.backend)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Text(formatTime(task.updatedAt))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Text(task.title)
                .font(.headline)
                .lineLimit(1)
            if let lastText = task.lastText, !lastText.isEmpty {
                Text(lastText)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if let error = task.error, !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 4)
    }
}

private func formatTime(_ timestamp: Double) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.dateFormat = "MM-dd HH:mm"
    return formatter.string(from: Date(timeIntervalSince1970: timestamp / 1000))
}
