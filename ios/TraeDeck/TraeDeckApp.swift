import SwiftUI

@main
struct TraeDeckApp: App {
    @StateObject private var state = AppState()

    var body: some Scene {
        WindowGroup {
            AppRoot()
                .environmentObject(state)
                .tint(.accentColor)
        }
    }
}

struct AppRoot: View {
    @EnvironmentObject private var state: AppState

    var body: some View {
        Group {
            if state.selectedMachine == nil {
                ConnectView()
            } else {
                MainTabs()
            }
        }
        .alert(
            "提示",
            isPresented: Binding(
                get: { state.error != nil },
                set: { if !$0 { state.error = nil } }
            )
        ) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(state.error ?? "")
        }
    }
}

private struct MainTabs: View {
    var body: some View {
        TabView {
            NavigationStack {
                TaskListView()
            }
            .tabItem { Label("任务", systemImage: "list.bullet") }

            NavigationStack {
                ConnectView()
            }
            .tabItem { Label("连接", systemImage: "link") }
        }
    }
}
