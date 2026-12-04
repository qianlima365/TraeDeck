import Foundation

struct AdapterCapabilities: Codable, Hashable {
    var send: Bool
    var resume: Bool
    var cancel: Bool
    var approvals: Bool
    var readonly: Bool
    var experimental: Bool
}

struct AdapterInfo: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var source: String
    var available: Bool
    var version: String?
    var reason: String?
    var capabilities: AdapterCapabilities?
}

struct MachineInfo: Codable {
    var id: String
    var name: String
    var platform: String
    var version: String
    var host: String?
    var port: Int?
    var adapters: [AdapterInfo]?
}

struct SavedMachine: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var baseURL: String
    var token: String

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case baseURL = "baseUrl"
        case token
    }
}

struct UploadedFile: Codable, Identifiable, Hashable {
    var id: String { path }
    var path: String
    var name: String
    var size: Int?
}

struct ProjectInfo: Codable, Identifiable, Hashable {
    var id: String { path }
    var path: String
    var name: String
    var isGit: Bool?
    var branch: String?
    var updatedAt: Double?
}

struct TaskSummary: Codable, Identifiable, Hashable {
    var id: String
    var title: String
    var source: String
    var backend: String
    var status: String
    var projectPath: String?
    var sessionId: String?
    var taskId: String?
    var startedAt: Double
    var updatedAt: Double
    var lastText: String?
    var error: String?
    var experimental: Bool?
}

struct PlanItem: Codable, Hashable {
    var id: String?
    var text: String
    var status: String?
}

struct PermissionOption: Codable, Hashable {
    var optionId: String
    var name: String?
    var kind: String?
}

enum JSONValue: Codable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .number(value): try container.encode(value)
        case let .bool(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }

    var display: String {
        switch self {
        case let .string(value):
            return value
        case let .number(value):
            return value.formatted(.number.precision(.fractionLength(0...6)))
        case let .bool(value):
            return value ? "true" : "false"
        case let .object(value):
            let data = (try? JSONSerialization.data(withJSONObject: value.jsonObject, options: [.prettyPrinted])) ?? Data()
            return String(data: data, encoding: .utf8) ?? "{}"
        case let .array(value):
            let data = (try? JSONSerialization.data(withJSONObject: value.map(\.jsonValue), options: [.prettyPrinted])) ?? Data()
            return String(data: data, encoding: .utf8) ?? "[]"
        case .null:
            return "null"
        }
    }

    fileprivate var jsonValue: Any {
        switch self {
        case let .string(value): return value
        case let .number(value): return value
        case let .bool(value): return value
        case let .object(value): return value.jsonObject
        case let .array(value): return value.map(\.jsonValue)
        case .null: return NSNull()
        }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "不支持的 JSON 值")
        }
    }
}

private extension Dictionary where Key == String, Value == JSONValue {
    var jsonObject: [String: Any] {
        mapValues { $0.jsonValue }
    }
}

struct TaskEvent: Codable, Identifiable, Hashable {
    let id = UUID()
    var type: String
    var eventID: String?
    var ts: Double?
    var role: String?
    var text: String?
    var replaceKey: String?
    /// 桌面版 Trae 面板提供：消耗额度
    var cost: String?
    /// 桌面版 Trae 面板提供：任务进度
    var progress: String?
    /// 桌面版 Trae 面板提供：建议指令
    var suggestions: [String]?
    var name: String?
    var status: String?
    var input: JSONValue?
    var output: String?
    var diff: String?
    var items: [PlanItem]?
    var requestId: String?
    var kind: String?
    var title: String?
    var options: [PermissionOption]?
    var message: String?
    var inputTokens: Double?
    var outputTokens: Double?
    var totalTokens: Double?

    enum CodingKeys: String, CodingKey {
        case type
        case eventID = "id"
        case ts
        case role
        case text
        case replaceKey
        case cost
        case progress
        case suggestions
        case name
        case status
        case input
        case output
        case diff
        case items
        case requestId
        case kind
        case title
        case options
        case message
        case inputTokens
        case outputTokens
        case totalTokens
    }
}

struct TaskDetail: Decodable {
    var task: TaskSummary
    var events: [TaskEvent]
}

struct CreateTaskInput: Encodable {
    var projectPath: String
    var prompt: String
    var title: String?
    var backend: String?
}

struct PromptInput: Encodable {
    var text: String
}

struct ApprovalDecision: Encodable {
    var approve: Bool
}

struct ApprovalInput: Encodable {
    var requestId: String
    var decision: ApprovalDecision
}

struct PairInput: Encodable {
    var code: String
}

struct PairResponse: Decodable {
    var token: String
    var machine: MachineInfo
}

struct PairInfo: Decodable {
    var machineId: String
    var name: String
    var host: String
    var port: Int
    var requiresPairing: Bool?
}

struct Envelope: Decodable {
    var type: String
    var taskId: String?
    var event: TaskEvent?
    var task: TaskSummary?
    var machine: MachineInfo?
    var adapters: [AdapterInfo]?
}

enum TaskStatusHelper {
    static let terminal = Set(["completed", "failed", "cancelled", "interrupted"])

    static func label(_ status: String) -> String {
        switch status {
        case "queued": return "排队中"
        case "running": return "运行中"
        case "idle": return "空闲"
        case "completed": return "已完成"
        case "failed": return "失败"
        case "interrupted": return "已中断"
        case "cancelled": return "已取消"
        default: return status
        }
    }
}
