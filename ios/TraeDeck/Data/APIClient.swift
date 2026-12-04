import Foundation

enum APIError: LocalizedError {
    case invalidURL
    case http(status: Int, message: String)
    case network(Error)
    case decoding(Error)

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "无效的请求地址"
        case let .http(_, message):
            return message
        case let .network(error):
            return error.localizedDescription
        case let .decoding(error):
            return "响应解析失败：\(error.localizedDescription)"
        }
    }
}

private struct ErrorResponse: Decodable {
    var error: String?
}

final class APIClient {
    private let session: URLSession

    init(session: URLSession = .shared) {
        self.session = session
    }

    func pairInfo(baseURL: String) async throws -> PairInfo {
        try await get(baseURL: baseURL, token: nil, path: "/api/pair/info")
    }

    func pair(baseURL: String, code: String) async throws -> PairResponse {
        try await post(baseURL: baseURL, token: nil, path: "/api/pair", body: PairInput(code: code))
    }

    func machine(_ machine: SavedMachine) async throws -> MachineInfo {
        try await get(machine: machine, path: "/api/machine")
    }

    func adapters(_ machine: SavedMachine) async throws -> [AdapterInfo] {
        try await get(machine: machine, path: "/api/adapters")
    }

    func projects(_ machine: SavedMachine) async throws -> [ProjectInfo] {
        try await get(machine: machine, path: "/api/projects")
    }

    func tasks(_ machine: SavedMachine) async throws -> [TaskSummary] {
        try await get(machine: machine, path: "/api/tasks")
    }

    func taskDetail(_ machine: SavedMachine, taskID: String) async throws -> TaskDetail {
        try await get(machine: machine, path: "/api/tasks/\(taskID)")
    }

    func createTask(_ machine: SavedMachine, input: CreateTaskInput) async throws -> TaskSummary {
        try await post(machine: machine, path: "/api/tasks", body: input)
    }

    func sendPrompt(_ machine: SavedMachine, taskID: String, text: String) async throws {
        try await perform(machine: machine, path: "/api/tasks/\(taskID)/prompt", body: PromptInput(text: text))
    }

    func cancelTask(_ machine: SavedMachine, taskID: String) async throws {
        try await perform(machine: machine, path: "/api/tasks/\(taskID)/cancel", body: EmptyBody())
    }

    func approve(_ machine: SavedMachine, taskID: String, requestID: String, approve: Bool) async throws {
        try await perform(
            machine: machine,
            path: "/api/tasks/\(taskID)/approve",
            body: ApprovalInput(requestId: requestID, decision: ApprovalDecision(approve: approve))
        )
    }

    /// 上传附件到守护进程，返回服务器上的绝对路径，供后续随消息发送。
    func upload(
        _ machine: SavedMachine,
        fileName: String,
        data: Data,
        mime: String?
    ) async throws -> UploadedFile {
        var components = URLComponents(string: machine.baseURL + "/api/uploads")
        components?.queryItems = [URLQueryItem(name: "name", value: fileName)]
        guard let url = components?.url else { throw APIError.invalidURL }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 60
        request.setValue("Bearer \(machine.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(mime ?? "application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.httpBody = data

        do {
            let (body, response) = try await session.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse else {
                throw APIError.network(URLError(.badServerResponse))
            }
            if !(200..<300).contains(httpResponse.statusCode) {
                let message = (try? JSONDecoder().decode(ErrorResponse.self, from: body).error)
                    ?? String(data: body, encoding: .utf8)
                    ?? "HTTP \(httpResponse.statusCode)"
                throw APIError.http(status: httpResponse.statusCode, message: message)
            }
            return try JSONDecoder().decode(UploadedFile.self, from: body)
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.network(error)
        }
    }

    private func get<T: Decodable>(machine: SavedMachine, path: String) async throws -> T {
        try await get(baseURL: machine.baseURL, token: machine.token, path: path)
    }

    private func get<T: Decodable>(baseURL: String, token: String?, path: String) async throws -> T {
        try await request(baseURL: baseURL, token: token, path: path, method: "GET", body: nil)
    }

    private func post<T: Decodable, B: Encodable>(machine: SavedMachine, path: String, body: B) async throws -> T {
        try await post(baseURL: machine.baseURL, token: machine.token, path: path, body: body)
    }

    private func post<T: Decodable, B: Encodable>(baseURL: String, token: String?, path: String, body: B) async throws -> T {
        let data = try JSONEncoder().encode(body)
        return try await request(baseURL: baseURL, token: token, path: path, method: "POST", body: data)
    }

    private func perform<B: Encodable>(machine: SavedMachine, path: String, body: B) async throws {
        let data = try JSONEncoder().encode(body)
        try await perform(baseURL: machine.baseURL, token: machine.token, path: path, method: "POST", body: data)
    }

    private func request<T: Decodable>(
        baseURL: String,
        token: String?,
        path: String,
        method: String,
        body: Data?
    ) async throws -> T {
        let data = try await perform(baseURL: baseURL, token: token, path: path, method: method, body: body)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }

    private func perform(
        baseURL: String,
        token: String?,
        path: String,
        method: String,
        body: Data?
    ) async throws -> Data {
        guard let url = URL(string: baseURL + path) else { throw APIError.invalidURL }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }

        do {
            let (data, response) = try await session.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse else {
                throw APIError.network(URLError(.badServerResponse))
            }
            if !(200..<300).contains(httpResponse.statusCode) {
                let message = (try? JSONDecoder().decode(ErrorResponse.self, from: data).error)
                    ?? String(data: data, encoding: .utf8)
                    ?? "HTTP \(httpResponse.statusCode)"
                throw APIError.http(status: httpResponse.statusCode, message: message)
            }
            return data
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.network(error)
        }
    }
}

private struct EmptyBody: Encodable {}
