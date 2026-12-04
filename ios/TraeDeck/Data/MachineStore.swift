import Foundation
import Combine

enum MachineInputError: LocalizedError {
    case emptyAddress
    case invalidAddress
    case missingToken

    var errorDescription: String? {
        switch self {
        case .emptyAddress: return "请填写机器地址"
        case .invalidAddress: return "机器地址格式无效"
        case .missingToken: return "缺少访问 token"
        }
    }
}

func normalizeBaseURL(_ input: String) throws -> String {
    let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { throw MachineInputError.emptyAddress }
    let text = value.lowercased().hasPrefix("http://") || value.lowercased().hasPrefix("https://")
        ? value
        : "http://\(value)"
    guard let components = URLComponents(string: text), let host = components.host, !host.isEmpty else {
        throw MachineInputError.invalidAddress
    }
    return text.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
}

func host(from baseURL: String) -> String {
    URLComponents(string: baseURL)?.host ?? baseURL
}

func parsePairLink(_ input: String) throws -> SavedMachine {
    let normalized = try normalizeBaseURL(input)
    guard var components = URLComponents(string: normalized) else { throw MachineInputError.invalidAddress }
    let params = (components.fragment ?? "")
        .split(separator: "&")
        .reduce(into: [String: String]()) { result, item in
            let pair = item.split(separator: "=", maxSplits: 1).map(String.init)
            if pair.count == 2 {
                result[pair[0]] = pair[1].removingPercentEncoding ?? pair[1]
            }
        }
    guard let token = params["token"], !token.isEmpty else { throw MachineInputError.missingToken }
    if let overridden = params["url"], let parsed = try? normalizeBaseURL(overridden) {
        components = URLComponents(string: parsed) ?? components
    }
    components.fragment = nil
    components.query = nil
    let baseURL = (components.string ?? normalized).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    return SavedMachine(id: "", name: components.host ?? baseURL, baseURL: baseURL, token: token)
}

final class MachineStore: ObservableObject {
    @Published private(set) var machines: [SavedMachine] = []
    @Published private(set) var selected: SavedMachine?

    private let defaults = UserDefaults.standard
    private let machinesKey = "traedeck.machines"
    private let selectedKey = "traedeck.selected"
    private let lastProjectKey = "traedeck.lastProject"
    private let lastBackendKey = "traedeck.lastBackend"

    var lastProjectPath: String { defaults.string(forKey: lastProjectKey) ?? "" }
    var lastBackend: String { defaults.string(forKey: lastBackendKey) ?? "" }

    func saveLastSelection(projectPath: String, backend: String) {
        if !projectPath.isEmpty { defaults.set(projectPath, forKey: lastProjectKey) }
        if !backend.isEmpty { defaults.set(backend, forKey: lastBackendKey) }
    }

    init() {
        reload()
    }

    func reload() {
        machines = loadMachines()
        let id = defaults.string(forKey: selectedKey) ?? ""
        selected = machines.first { $0.id == id } ?? machines.first
    }

    @discardableResult
    func save(baseURL: String, token: String, name: String? = nil) throws -> SavedMachine {
        let normalized = try normalizeBaseURL(baseURL)
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanToken.isEmpty else { throw MachineInputError.missingToken }

        var items = machines
        let saved: SavedMachine
        if let index = items.firstIndex(where: { $0.baseURL == normalized }) {
            saved = SavedMachine(
                id: items[index].id,
                name: name?.isEmpty == false ? name! : items[index].name,
                baseURL: normalized,
                token: cleanToken
            )
            items[index] = saved
        } else {
            saved = SavedMachine(
                id: UUID().uuidString,
                name: name?.isEmpty == false ? name! : host(from: normalized),
                baseURL: normalized,
                token: cleanToken
            )
            items.append(saved)
        }
        persist(items)
        defaults.set(saved.id, forKey: selectedKey)
        selected = saved
        return saved
    }

    func select(_ id: String) {
        defaults.set(id, forKey: selectedKey)
        selected = machines.first { $0.id == id }
    }

    func remove(_ id: String) {
        var items = machines.filter { $0.id != id }
        persist(items)
        if selected?.id == id {
            selected = items.first
            defaults.set(selected?.id ?? "", forKey: selectedKey)
        }
    }

    private func loadMachines() -> [SavedMachine] {
        guard let data = defaults.data(forKey: machinesKey) else { return [] }
        return (try? JSONDecoder().decode([SavedMachine].self, from: data)) ?? []
    }

    private func persist(_ machines: [SavedMachine]) {
        if let data = try? JSONEncoder().encode(machines) {
            defaults.set(data, forKey: machinesKey)
        }
        self.machines = machines
    }
}
