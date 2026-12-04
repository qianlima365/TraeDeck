import SwiftUI

struct ConnectView: View {
    @EnvironmentObject private var state: AppState
    @State private var mode = 0
    @State private var address = ""
    @State private var token = ""
    @State private var pairLink = ""
    @State private var pairCode = ""
    @StateObject private var discovery = LanDiscovery()
    @State private var showScanner = false

    var body: some View {
        Form {
            if !state.machines.isEmpty {
                Section("我的机器") {
                    ForEach(state.machines) { machine in
                        MachineRow(machine: machine, selected: machine.id == state.selectedMachine?.id) {
                            state.selectMachine(machine.id)
                        } onRemove: {
                            state.removeMachine(machine.id)
                        }
                    }
                }
            }

            Section("局域网发现") {
                Button(discovery.isSearching ? "正在搜索…（点击停止）" : "搜索局域网机器") {
                    if discovery.isSearching {
                        discovery.stop()
                    } else {
                        discovery.start()
                    }
                }

                ForEach(discovery.machines) { machine in
                    Button {
                        address = machine.address
                        mode = 2
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(machine.name)
                                    .foregroundStyle(.primary)
                                Text(machine.address)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text("配对")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                if let error = discovery.errorText {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            Section("添加连接") {
                Picker("连接方式", selection: $mode) {
                    Text("Token").tag(0)
                    Text("配对链接").tag(1)
                    Text("配对码").tag(2)
                }
                .pickerStyle(.segmented)

                Button {
                    showScanner = true
                } label: {
                    Label("扫描配对二维码", systemImage: "qrcode.viewfinder")
                }

                if mode != 1 {
                    TextField("机器地址，例如 192.168.1.10:3900", text: $address)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                }

                switch mode {
                case 0:
                    SecureField("访问 Token", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                case 1:
                    TextField("粘贴完整配对链接", text: $pairLink, axis: .vertical)
                        .lineLimit(2...4)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                default:
                    TextField("六位配对码", text: $pairCode)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Button {
                    submit()
                } label: {
                    HStack {
                        if state.busy {
                            ProgressView()
                        }
                        Text(state.selectedMachine == nil ? "连接" : "保存并切换")
                            .frame(maxWidth: .infinity)
                    }
                }
                .disabled(state.busy || !canSubmit)
            }

            if let info = state.machineInfo {
                Section("当前机器") {
                    LabeledContent("名称", value: info.name)
                    LabeledContent("平台", value: info.platform)
                    LabeledContent("版本", value: info.version)
                    LabeledContent("可用后端", value: "\(state.adapters.filter(\.available).count)")
                }
            }
        }
        .navigationTitle("连接")
        .sheet(isPresented: $showScanner) {
            QRScannerView { code in
                showScanner = false
                state.connectWithPairLink(code)
            }
            .ignoresSafeArea()
        }
        .onDisappear {
            discovery.stop()
        }
    }

    private var canSubmit: Bool {
        switch mode {
        case 0:
            return !address.isEmpty && !token.isEmpty
        case 1:
            return !pairLink.isEmpty
        default:
            return !address.isEmpty && !pairCode.isEmpty
        }
    }

    private func submit() {
        switch mode {
        case 0:
            state.connectWithToken(address: address, token: token)
        case 1:
            state.connectWithPairLink(pairLink)
        default:
            state.pair(address: address, code: pairCode)
        }
    }
}

private struct MachineRow: View {
    let machine: SavedMachine
    let selected: Bool
    let onSelect: () -> Void
    let onRemove: () -> Void

    var body: some View {
        HStack {
            Button(action: onSelect) {
                HStack(spacing: 12) {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(selected ? Color.accentColor : .secondary)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(machine.name.isEmpty ? machine.baseURL : machine.name)
                            .foregroundStyle(.primary)
                        Text(machine.baseURL)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Spacer()
            Button(role: .destructive, action: onRemove) {
                Image(systemName: "trash")
            }
            .buttonStyle(.borderless)
        }
    }
}
