import SwiftUI

/// 与网页登录相同：服务器地址 + 密码，得到一个 180 天的登录会话
@MainActor
struct LoginView: View {
    @Environment(AppModel.self) private var model
    @State private var server = ""
    @State private var password = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focus: Field?

    enum Field { case server, password }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://calends.example.com", text: $server)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .server)
                        .submitLabel(.next)
                        .onSubmit { focus = .password }
                } header: {
                    Text("Server")
                } footer: {
                    Text("The address you open Calends at in the browser, including any base path.")
                }
                Section("Password") {
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                        .focused($focus, equals: .password)
                        .submitLabel(.go)
                        .onSubmit(submit)
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button(action: submit) {
                        HStack {
                            Text("Sign in")
                            Spacer()
                            if busy { ProgressView() }
                        }
                    }
                    .disabled(busy || server.isEmpty || password.isEmpty)
                } footer: {
                    Text("Passkey sign-in is not supported in the app yet. Signing in adds this iPhone to Settings → Signed-in devices.")
                }
            }
            .navigationTitle("Calends")
            .onAppear {
                if server.isEmpty { server = model.savedServer }
                focus = server.isEmpty ? .server : .password
            }
        }
    }

    private func submit() {
        guard !busy, !server.isEmpty, !password.isEmpty else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await model.signIn(server: server, password: password)
                password = ""
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
