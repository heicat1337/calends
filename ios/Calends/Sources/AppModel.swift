import CalendsKit
import Foundation
import Observation

/// App 的全部状态：连接哪个服务器、是否已登录、当前查看的月份和该月的记账数据
@MainActor
@Observable
final class AppModel {
    private static let serverKey = "serverURL"
    private static let lastCategoryKey = "lastCategoryId"

    private(set) var client: APIClient?
    var month: String?
    private(set) var view: BudgetView?
    private(set) var loading = false
    /// 读取失败的提示；已有数据时仍保留旧数据显示，不当作空账本
    var loadError: String?

    var serverURL: URL? { client?.baseURL }
    var signedIn: Bool { client?.session != nil }

    /// 最近记账用的类别，下次新记一笔时默认选中
    var lastCategoryId: String? {
        get { UserDefaults.standard.string(forKey: Self.lastCategoryKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.lastCategoryKey) }
    }

    init() {
        if let s = UserDefaults.standard.string(forKey: Self.serverKey), let url = URL(string: s) {
            client = APIClient(baseURL: url, session: Keychain.read(url.absoluteString))
        }
    }

    var savedServer: String { UserDefaults.standard.string(forKey: Self.serverKey) ?? "" }

    // MARK: 登录

    func signIn(server: String, password: String) async throws {
        guard let url = APIClient.normalize(server) else { throw APIError.badResponse(String(localized: "Enter a valid server address.")) }
        let c = APIClient(baseURL: url)
        let status = try await c.authStatus()
        if status.needsSetup { throw APIError.badResponse(String(localized: "This server has no password yet. Finish setup in the browser first.")) }
        let token = try await c.login(password: password)
        Keychain.write(url.absoluteString, token)
        UserDefaults.standard.set(url.absoluteString, forKey: Self.serverKey)
        client = c
        view = nil
        month = nil
        await load()
    }

    func signOut() async {
        guard let c = client else { return }
        await c.logout()
        Keychain.write(c.baseURL.absoluteString, nil)
        client = APIClient(baseURL: c.baseURL)
        view = nil
        month = nil
        loadError = nil
    }

    /// 服务端说会话失效：丢掉本地令牌，回到登录页
    private func expired() {
        guard let c = client else { return }
        Keychain.write(c.baseURL.absoluteString, nil)
        client = APIClient(baseURL: c.baseURL)
        view = nil
    }

    // MARK: 数据

    private var seq = 0

    func load() async {
        guard let c = client, signedIn else { return }
        seq += 1
        let mine = seq
        loading = true
        defer { if mine == seq { loading = false } }
        do {
            let v = try await c.budget(month: month)
            // 快速切换月份时只采用最后一次请求的结果
            guard mine == seq else { return }
            view = v
            month = v.month
            loadError = nil
        } catch APIError.unauthorized {
            expired()
        } catch {
            guard mine == seq else { return }
            loadError = error.localizedDescription
        }
    }

    func shiftMonth(_ n: Int) async {
        guard let m = month ?? view?.month else { return }
        month = Month.add(m, n)
        await load()
    }

    func goToCurrentMonth() async {
        guard let today = view?.today else { return }
        month = Month.of(today)
        await load()
    }

    /// 写操作：失败时抛给表单显示，成功后重新读取（结余由服务端重算）
    func write(_ op: (APIClient) async throws -> Void) async throws {
        guard let c = client else { throw APIError.unauthorized }
        do {
            try await op(c)
        } catch APIError.unauthorized {
            expired()
            throw APIError.unauthorized
        }
        await load()
    }

    func save(entry id: String?, _ input: EntryInput) async throws {
        try await write { c in
            if let id { _ = try await c.updateEntry(id: id, input) } else { _ = try await c.createEntry(input) }
        }
        lastCategoryId = input.category
    }

    func delete(entry id: String) async throws {
        try await write { try await $0.deleteEntry(id: id) }
    }

    func save(transfer id: String?, _ input: TransferInput) async throws {
        try await write { c in
            if let id { _ = try await c.updateTransfer(id: id, input) } else { _ = try await c.createTransfer(input) }
        }
    }

    func delete(transfer id: String) async throws {
        try await write { try await $0.deleteTransfer(id: id) }
    }
}
