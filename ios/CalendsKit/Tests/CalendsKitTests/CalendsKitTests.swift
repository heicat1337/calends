import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import CalendsKit

final class MonthTests: XCTestCase {
    func testAdd() {
        XCTAssertEqual(Month.add("2026-12", 1), "2027-01")
        XCTAssertEqual(Month.add("2027-01", -1), "2026-12")
        XCTAssertEqual(Month.add("2026-03", -15), "2024-12")
        XCTAssertEqual(Month.add("2026-03", 0), "2026-03")
    }

    func testDayRoundTrip() {
        let d = Month.dayDate("2026-02-28")!
        XCTAssertEqual(Month.dayString(d), "2026-02-28")
        XCTAssertNil(Month.dayDate("2026-13-01"))
    }
}

final class MoneyTests: XCTestCase {
    func testParse() {
        XCTAssertEqual(Money.parse("12.5", currency: "CNY"), 12.5)
        XCTAssertEqual(Money.parse(" 12,5 ", currency: "EUR"), 12.5)
        XCTAssertEqual(Money.parse("1,234.56", currency: "USD"), 1234.56)
        XCTAssertEqual(Money.parse("1,234", currency: "USD"), 1234)
        XCTAssertEqual(Money.parse("-3", currency: "CNY"), -3)
        XCTAssertNil(Money.parse("0", currency: "CNY"))
        XCTAssertNil(Money.parse("abc", currency: "CNY"))
        XCTAssertNil(Money.parse("", currency: "CNY"))
        // 超出币种小数位：服务端会拒收，输入端先拦下
        XCTAssertNil(Money.parse("1.234", currency: "CNY"))
        XCTAssertNil(Money.parse("100.5", currency: "JPY"))
        XCTAssertEqual(Money.parse("100", currency: "JPY"), 100)
    }

    func testDisplayDecimals() {
        XCTAssertEqual(Money.displayDecimals("CNY"), 2)
        XCTAssertEqual(Money.displayDecimals("JPY"), 0)
        XCTAssertEqual(Money.displayDecimals("TWD"), 0)
    }
}

/// 记录请求、返回预设响应
final class StubTransport: HTTPTransport, @unchecked Sendable {
    var requests: [URLRequest] = []
    var reply: (Int, String, [String: String]) = (200, "{}", [:])
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let res = HTTPURLResponse(url: request.url!, statusCode: reply.0, httpVersion: "HTTP/1.1", headerFields: reply.2)!
        return (Data(reply.1.utf8), res)
    }
}

final class APIClientTests: XCTestCase {
    func testNormalize() {
        XCTAssertEqual(APIClient.normalize("calends.example.com/")?.absoluteString, "https://calends.example.com")
        XCTAssertEqual(APIClient.normalize("http://192.168.1.2:8787")?.absoluteString, "http://192.168.1.2:8787")
        XCTAssertEqual(APIClient.normalize("https://x.com/calends//")?.absoluteString, "https://x.com/calends")
        XCTAssertNil(APIClient.normalize(""))
        XCTAssertNil(APIClient.normalize("ftp://x.com"))
    }

    func testBasePathAndQuery() {
        let c = APIClient(baseURL: URL(string: "https://x.com/calends")!)
        XCTAssertEqual(c.url("/api/budget", query: [URLQueryItem(name: "month", value: "2026-12")]).absoluteString, "https://x.com/calends/api/budget?month=2026-12")
    }

    func testLoginStoresCookieAndSendsIt() async throws {
        let t = StubTransport()
        t.reply = (200, #"{"ok":true}"#, ["Set-Cookie": "sid=abc123; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=15552000"])
        let c = APIClient(baseURL: URL(string: "https://x.com")!, transport: t)
        let token = try await c.login(password: "hunter22")
        XCTAssertEqual(token, "abc123")
        let login = t.requests[0]
        XCTAssertEqual(login.httpMethod, "POST")
        XCTAssertNil(login.value(forHTTPHeaderField: "origin"))
        XCTAssertEqual(String(data: login.httpBody!, encoding: .utf8), #"{"password":"hunter22"}"#)

        t.reply = (200, #"{"id":"e1","categoryId":"c1","date":"2026-12-09","amount":12.5,"note":"午饭","source":"web"}"#, [:])
        let e = try await c.createEntry(EntryInput(category: "c1", amount: 12.5, date: "2026-12-09", note: "午饭"))
        XCTAssertEqual(e.note, "午饭")
        XCTAssertEqual(t.requests[1].value(forHTTPHeaderField: "cookie"), "sid=abc123")
        XCTAssertEqual(t.requests[1].value(forHTTPHeaderField: "content-type"), "application/json")
    }

    func testWrongPasswordShowsServerMessage() async {
        let t = StubTransport()
        t.reply = (401, #"{"error":"密码不对"}"#, [:])
        let c = APIClient(baseURL: URL(string: "https://x.com")!, transport: t)
        do {
            try await c.login(password: "x")
            XCTFail("should throw")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 401, message: "密码不对"))
        }
    }

    func testExpiredSessionIsUnauthorized() async {
        let t = StubTransport()
        t.reply = (401, #"{"error":"unauthorized"}"#, [:])
        let c = APIClient(baseURL: URL(string: "https://x.com")!, session: "old", transport: t)
        do {
            _ = try await c.budget()
            XCTFail("should throw")
        } catch {
            XCTAssertEqual(error as? APIError, .unauthorized)
        }
    }

    func testNonCalendsServer() async {
        let t = StubTransport()
        t.reply = (404, "<html>nope</html>", [:])
        let c = APIClient(baseURL: URL(string: "https://x.com")!, session: "s", transport: t)
        do {
            _ = try await c.budget()
            XCTFail("should throw")
        } catch {
            guard case .badResponse = error as? APIError else { return XCTFail("\(error)") }
        }
    }

    func testDecodeBudgetView() async throws {
        let t = StubTransport()
        t.reply = (200, Fixture.budget, [:])
        let c = APIClient(baseURL: URL(string: "https://x.com")!, session: "s", transport: t)
        let v = try await c.budget(month: "2026-12")
        XCTAssertEqual(t.requests[0].url?.absoluteString, "https://x.com/api/budget?month=2026-12")
        XCTAssertEqual(v.today, "2026-12-09")
        XCTAssertEqual(v.summary.rows.count, 2)
        XCTAssertEqual(v.summary.rows[0].balance, 1387.5)
        XCTAssertEqual(v.category("c1")?.label, "🍜 Food")
        XCTAssertEqual(v.category("c2")?.fixed?.day, 1)
        XCTAssertEqual(v.entriesNewestFirst.map(\.id), ["e3", "e2", "e1"])
        XCTAssertEqual(v.monthTransfers.map(\.id), ["t1"])
        // 已停用的 c2 不出现在新记一笔的类别里
        XCTAssertEqual(v.activeCategories.map(\.id), ["c1"])
    }
}

enum Fixture {
    static let budget = #"""
    {"month":"2026-12","today":"2026-12-09",
     "categories":[
       {"id":"c1","name":"Food","currency":"CNY","amounts":[{"from":"2026-11","amount":1500}],"icon":"🍜","sort":0,"keywords":"lunch"},
       {"id":"c2","name":"Rent","currency":"CNY","amounts":[{"from":"2026-01","amount":4000}],"endMonth":"2026-11","icon":"","sort":1,"fixed":{"amount":4000,"day":1,"note":"rent","since":"2026-01","through":"2026-11"}}
     ],
     "flows":[{"categoryId":"c1","month":"2026-12","spent":112.5,"transferred":1500}],
     "entries":[
       {"id":"e1","categoryId":"c1","date":"2026-12-02","amount":100,"note":"","source":"telegram"},
       {"id":"e3","categoryId":"c1","date":"2026-12-08","amount":5,"note":"later","source":"web"},
       {"id":"e2","categoryId":"c1","date":"2026-12-08","amount":12.5,"note":"coffee","source":"web"}
     ],
     "transfers":[
       {"id":"t0","categoryId":"c1","date":"2026-11-30","amount":100,"dest":"savings","note":""},
       {"id":"t1","categoryId":"c1","date":"2026-12-05","amount":1500,"dest":"savings","note":""}
     ],
     "settings":{"monthlyDigest":true},
     "summary":{"rows":[
       {"category":{"id":"c1","name":"Food","currency":"CNY","amounts":[{"from":"2026-11","amount":1500}],"icon":"🍜","sort":0},"month":"2026-12","allotted":1500,"spent":112.5,"transferred":1500,"monthLeft":1387.5,"carryIn":1500,"balance":1387.5,"active":true},
       {"category":{"id":"c2","name":"Rent","currency":"CNY","amounts":[{"from":"2026-01","amount":4000}],"endMonth":"2026-11","icon":"","sort":1},"month":"2026-12","allotted":0,"spent":0,"transferred":0,"monthLeft":0,"carryIn":0,"balance":0,"active":false}
     ],"totals":[{"currency":"CNY","allotted":1500,"spent":112.5,"transferred":1500,"monthLeft":1387.5,"balance":1387.5}]}}
    """#
}
