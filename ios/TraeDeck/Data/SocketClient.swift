import Foundation

enum SocketUpdate {
    case connected
    case disconnected(String?)
    case hello(MachineInfo)
    case event(String, TaskEvent)
    case task(TaskSummary)
    case adapters([AdapterInfo])
}

final class SocketClient {
    func updates(for machine: SavedMachine) -> AsyncStream<SocketUpdate> {
        AsyncStream { continuation in
            let task = Task {
                await run(machine: machine, continuation: continuation)
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    private func run(machine: SavedMachine, continuation: AsyncStream<SocketUpdate>.Continuation) async {
        var backoff = 1
        while !Task.isCancelled {
            do {
                try await open(machine: machine, continuation: continuation)
                continuation.yield(.disconnected("连接已断开"))
            } catch {
                continuation.yield(.disconnected(error.localizedDescription))
            }
            if Task.isCancelled { break }
            continuation.yield(.disconnected("正在重连"))
            try? await Task.sleep(nanoseconds: UInt64(min(backoff, 15) * 1_000_000_000))
            backoff = min(backoff * 2, 15)
        }
        continuation.finish()
    }

    private func open(machine: SavedMachine, continuation: AsyncStream<SocketUpdate>.Continuation) async throws {
        guard var components = URLComponents(string: machine.baseURL) else { throw APIError.invalidURL }
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/ws"
        components.queryItems = [URLQueryItem(name: "token", value: machine.token)]
        guard let url = components.url else { throw APIError.invalidURL }

        let task = URLSession.shared.webSocketTask(with: url)
        task.resume()
        continuation.yield(.connected)

        while !Task.isCancelled {
            let message = try await task.receive()
            if case let .string(text) = message {
                parse(text: text, continuation: continuation)
            }
        }
        task.cancel(with: .normalClosure, reason: nil)
    }

    private func parse(text: String, continuation: AsyncStream<SocketUpdate>.Continuation) {
        guard let data = text.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { return }
        switch envelope.type {
        case "hello":
            if let machine = envelope.machine { continuation.yield(.hello(machine)) }
        case "event":
            if let taskID = envelope.taskId, let event = envelope.event {
                continuation.yield(.event(taskID, event))
            }
        case "task":
            if let task = envelope.task { continuation.yield(.task(task)) }
        case "adapters":
            if let adapters = envelope.adapters { continuation.yield(.adapters(adapters)) }
        default:
            break
        }
    }
}
