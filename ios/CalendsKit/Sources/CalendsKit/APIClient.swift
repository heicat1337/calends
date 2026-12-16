import Foundation
#if canImport(FoundationNetworking)
@preconcurrency import FoundationNetworking
#endif

public enum APIError: Error, Equatable, LocalizedError {
    /// 会话失效或未登录（401）：需要重新登录
    case unauthorized
    /// 服务端返回的错误，message 是服务端按 Accept-Language 本地化后的文字
    case server(status: Int, message: String)
    /// 服务器地址不对、不是 Calends，或返回的内容无法解析
    case badResponse(String)
    case transport(String)

    public var errorDescription: String? {
        switch self {
        case .unauthorized: return L("Session expired. Please sign in again.")
        case let .server(_, message): return message
        case let .badResponse(m): return m
        case let .transport(m): return m
        }
    }
}

/// 自己发送 Cookie：会话令牌由调用方存进钥匙串，不交给系统 Cookie 存储
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport, @unchecked Sendable {
    let session: URLSession
    public init() {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.timeoutIntervalForRequest = 30
        session = URLSession(configuration: c)
    }
    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        #if canImport(FoundationNetworking)
        // Linux 的 Foundation 没有 async data(for:)；只有 swift test 会走到这里
        let (data, res): (Data, URLResponse) = try await withCheckedThrowingContinuation { cont in
            session.dataTask(with: request) { d, r, e in
                if let e { cont.resume(throwing: e) } else { cont.resume(returning: (d ?? Data(), r!)) }
            }.resume()
        }
        #else
        let (data, res) = try await session.data(for: request)
        #endif
        guard let http = res as? HTTPURLResponse else { throw APIError.badResponse("not http") }
        return (data, http)
    }
}

/// Calends 服务端的登录会话客户端，只走现有的 /api/*：
/// - 用密码调用 /api/login，取回 `sid` 会话 Cookie（180 天，和网页登录同一种会话，会出现在「设置 → 登录设备」里）
/// - 之后每个请求手动带上这个 Cookie；原生请求不带 Origin，服务端的同源检查放行
public final class APIClient: @unchecked Sendable {
    public static let cookieName = "sid"

    /// 部署地址，可带 BASE_PATH（如 https://example.com/calends）
    public let baseURL: URL
    private let transport: HTTPTransport
    private let lock = NSLock()
    private var _session: String?

    public init(baseURL: URL, session: String? = nil, transport: HTTPTransport = URLSessionTransport()) {
        self.baseURL = baseURL
        self.transport = transport
        _session = session
    }

    public var session: String? {
        lock.lock(); defer { lock.unlock() }
        return _session
    }

    private func setSession(_ s: String?) {
        lock.lock(); _session = s; lock.unlock()
    }

    /// 用户输入的地址整理成 URL：缺协议时补 https，去掉结尾斜杠
    public static func normalize(_ input: String) -> URL? {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http", url.host != nil else { return nil }
        return url
    }

    func url(_ path: String, query: [URLQueryItem] = []) -> URL {
        var c = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        c.path = (c.path.hasSuffix("/") ? String(c.path.dropLast()) : c.path) + path
        if !query.isEmpty { c.queryItems = query }
        return c.url!
    }

    func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil) -> URLRequest {
        var r = URLRequest(url: url(path, query: query))
        r.httpMethod = method
        r.setValue("application/json", forHTTPHeaderField: "accept")
        if let body {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "content-type")
        }
        if let s = session { r.setValue("\(Self.cookieName)=\(s)", forHTTPHeaderField: "cookie") }
        return r
    }

    private func send(_ r: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.send(r)
        } catch let e as APIError {
            throw e
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
    }

    /// login 为 true 时 401 是「密码错误」，带服务端的提示文字，不当作会话失效
    private static func check(_ data: Data, _ res: HTTPURLResponse, login: Bool = false) throws {
        if res.statusCode == 401 && !login { throw APIError.unauthorized }
        guard (200..<300).contains(res.statusCode) else {
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
            if let msg { throw APIError.server(status: res.statusCode, message: msg) }
            throw APIError.badResponse(String(format: L("Unexpected response (HTTP %d). Check the server address."), res.statusCode))
        }
    }

    private struct ErrorBody: Decodable { let error: String }

    func call<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], as: T.Type) async throws -> T {
        try await call(method, path, query: query, data: nil, as: T.self)
    }

    func call<B: Encodable, T: Decodable>(_ method: String, _ path: String, body: B, as: T.Type) async throws -> T {
        try await call(method, path, data: try JSONEncoder().encode(body), as: T.self)
    }

    private func call<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], data: Data?, as: T.Type) async throws -> T {
        let (d, res) = try await send(request(method, path, query: query, body: data))
        try Self.check(d, res)
        do {
            return try JSONDecoder().decode(T.self, from: d)
        } catch {
            throw APIError.badResponse(L("The server's reply could not be read. Is it running a version of Calends with the iOS API?"))
        }
    }

    private struct OK: Decodable {}

    // MARK: 登录

    public func authStatus() async throws -> AuthStatus {
        try await call("GET", "/api/auth/status", as: AuthStatus.self)
    }

    /// 成功后返回会话令牌（调用方存进钥匙串）
    @discardableResult
    public func login(password: String) async throws -> String {
        struct Body: Encodable { let password: String }
        let (d, res) = try await send(request("POST", "/api/login", body: try JSONEncoder().encode(Body(password: password))))
        try Self.check(d, res, login: true)
        guard let token = Self.sessionCookie(res) else { throw APIError.badResponse(L("Signed in, but the server sent no session cookie.")) }
        setSession(token)
        return token
    }

    /// 从 Set-Cookie 里取出 sid
    static func sessionCookie(_ res: HTTPURLResponse) -> String? {
        let header = res.value(forHTTPHeaderField: "set-cookie") ?? ""
        for part in header.split(separator: ";") {
            let kv = part.trimmingCharacters(in: .whitespaces)
            let prefix = "\(cookieName)="
            if kv.hasPrefix(prefix) {
                let v = String(kv.dropFirst(prefix.count))
                return v.isEmpty ? nil : (v.removingPercentEncoding ?? v)
            }
        }
        return nil
    }

    /// 注销服务端会话；网络失败也清掉本地令牌
    public func logout() async {
        if session != nil { _ = try? await send(request("POST", "/api/logout")) }
        setSession(nil)
    }

    // MARK: 记账

    public func budget(month: String? = nil) async throws -> BudgetView {
        try await call("GET", "/api/budget", query: month.map { [URLQueryItem(name: "month", value: $0)] } ?? [], as: BudgetView.self)
    }

    public func createEntry(_ e: EntryInput) async throws -> BudgetEntry {
        try await call("POST", "/api/budget/entries", body: e, as: BudgetEntry.self)
    }

    public func updateEntry(id: String, _ e: EntryInput) async throws -> BudgetEntry {
        try await call("PATCH", "/api/budget/entries/\(id)", body: e, as: BudgetEntry.self)
    }

    public func deleteEntry(id: String) async throws {
        _ = try await call("DELETE", "/api/budget/entries/\(id)", as: OK.self)
    }

    public func createTransfer(_ x: TransferInput) async throws -> BudgetTransfer {
        try await call("POST", "/api/budget/transfers", body: x, as: BudgetTransfer.self)
    }

    public func updateTransfer(id: String, _ x: TransferInput) async throws -> BudgetTransfer {
        try await call("PATCH", "/api/budget/transfers/\(id)", body: x, as: BudgetTransfer.self)
    }

    public func deleteTransfer(id: String) async throws {
        _ = try await call("DELETE", "/api/budget/transfers/\(id)", as: OK.self)
    }
}
