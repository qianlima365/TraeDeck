import Foundation

/// 局域网中通过 Bonjour 发现的 TraeDeck 机器。
struct DiscoveredMachine: Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let port: Int

    var address: String { "\(host):\(port)" }
}

/// 浏览 `_traedeck._tcp` 服务，发现同一局域网中的守护进程。
/// 浏览与解析都在主线程 RunLoop 上调度，回调可直接更新 SwiftUI 状态。
final class LanDiscovery: NSObject, ObservableObject {
    @Published private(set) var machines: [DiscoveredMachine] = []
    @Published private(set) var isSearching = false
    @Published var errorText: String?

    private var browser: NetServiceBrowser?
    private var services: [String: NetService] = [:]
    private var stopWorkItem: DispatchWorkItem?

    func start() {
        stop()
        errorText = nil
        isSearching = true
        machines = []
        services = [:]

        let browser = NetServiceBrowser()
        browser.delegate = self
        browser.searchForServices(ofType: "_traedeck._tcp.", inDomain: "local.")
        self.browser = browser

        let item = DispatchWorkItem { [weak self] in
            self?.stop()
        }
        stopWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: item)
    }

    func stop() {
        stopWorkItem?.cancel()
        stopWorkItem = nil
        browser?.stop()
        browser = nil
        services.values.forEach { $0.stop() }
        services = [:]
        isSearching = false
    }

    private func add(_ service: NetService) {
        guard services[service.name] == nil else { return }
        services[service.name] = service
        service.delegate = self
        service.resolve(withTimeout: 5)
    }

    private func didResolve(_ service: NetService) {
        guard service.port > 0 else { return }
        let host = (service.hostName ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard !host.isEmpty else { return }
        let machine = DiscoveredMachine(
            id: service.name,
            name: service.name,
            host: host,
            port: service.port
        )
        if let index = machines.firstIndex(where: { $0.id == machine.id }) {
            machines[index] = machine
        } else {
            machines.append(machine)
        }
    }
}

extension LanDiscovery: NetServiceBrowserDelegate, NetServiceDelegate {
    func netServiceBrowser(
        _ browser: NetServiceBrowser,
        didFind service: NetService,
        moreComing: Bool
    ) {
        add(service)
    }

    func netServiceBrowser(
        _ browser: NetServiceBrowser,
        didNotSearch errorDict: [String: NSNumber]
    ) {
        errorText = "局域网发现启动失败"
        isSearching = false
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        didResolve(sender)
    }

    func netService(
        _ sender: NetService,
        didNotResolve errorDict: [String: NSNumber]?
    ) {
        // 单台设备解析失败不影响其他设备
    }
}
