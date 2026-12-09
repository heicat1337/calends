import Foundation

// 与 shared/budget.ts、worker/budget.ts 的 JSON 形状一一对应。
// 结余、本月剩余等数字由服务端用 shared/budget.ts 算好放在 `summary` 里，App 只显示，不重算。

public struct BudgetAmount: Codable, Hashable, Sendable {
    public var from: String
    public var amount: Double
}

public struct BudgetFixed: Codable, Hashable, Sendable {
    public var amount: Double
    public var day: Int
    public var note: String
    public var since: String
    public var through: String?
}

public struct BudgetCategory: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var currency: String
    public var amounts: [BudgetAmount]
    public var endMonth: String?
    public var icon: String
    public var sort: Int
    public var keywords: String?
    public var fixed: BudgetFixed?

    /// 网页端同样的写法：图标在前，名称在后
    public var label: String { icon.isEmpty ? name : "\(icon) \(name)" }
}

public struct BudgetEntry: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var categoryId: String
    /// YYYY-MM-DD
    public var date: String
    /// 类别币种；退款为负
    public var amount: Double
    public var note: String
    /// web / assistant / mcp / api / telegram / auto；未知值原样保留
    public var source: String
}

public struct BudgetTransfer: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var categoryId: String
    public var date: String
    public var amount: Double
    public var dest: String
    public var note: String
}

public struct CategorySummary: Codable, Hashable, Sendable {
    public var category: BudgetCategory
    public var month: String
    public var allotted: Double
    public var spent: Double
    public var transferred: Double
    public var monthLeft: Double
    public var carryIn: Double
    public var balance: Double
    public var active: Bool
}

public struct CurrencyTotal: Codable, Hashable, Sendable {
    public var currency: String
    public var allotted: Double
    public var spent: Double
    public var transferred: Double
    public var monthLeft: Double
    public var balance: Double
}

public struct BudgetSummary: Codable, Hashable, Sendable {
    public var rows: [CategorySummary]
    public var totals: [CurrencyTotal]
}

/// GET /api/budget?month=YYYY-MM
public struct BudgetView: Codable, Sendable {
    public var month: String
    public var today: String
    public var categories: [BudgetCategory]
    /// 只含该月的花费
    public var entries: [BudgetEntry]
    /// 全部转出记录
    public var transfers: [BudgetTransfer]
    public var summary: BudgetSummary

    public func category(_ id: String) -> BudgetCategory? { categories.first { $0.id == id } }

    /// 该月花费，按日期倒序；同一天保持服务端顺序（服务端已按 date DESC, created_at DESC 排好，后记的在前）
    public var entriesNewestFirst: [BudgetEntry] {
        entries.enumerated().sorted { a, b in a.element.date == b.element.date ? a.offset < b.offset : a.element.date > b.element.date }.map(\.element)
    }

    /// 该月的转出记录
    public var monthTransfers: [BudgetTransfer] {
        transfers.filter { Month.of($0.date) == month }.sorted { $0.date > $1.date }
    }

    /// 还在放额度的类别（新记一笔时可选）
    public var activeCategories: [BudgetCategory] {
        let active = Set(summary.rows.filter(\.active).map(\.category.id))
        let list = categories.filter { active.contains($0.id) }
        return list.isEmpty ? categories : list
    }
}

/// GET /api/auth/status
public struct AuthStatus: Codable, Sendable {
    public var needsSetup: Bool
    public var passkeys: Int
}

/// 新建或修改花费；修改时未给的字段沿用原值
public struct EntryInput: Encodable, Sendable {
    /// 类别 id
    public var category: String
    public var amount: Double
    public var date: String
    public var note: String
    public init(category: String, amount: Double, date: String, note: String) {
        self.category = category
        self.amount = amount
        self.date = date
        self.note = note
    }
}

public struct TransferInput: Encodable, Sendable {
    public var category: String
    public var amount: Double
    public var date: String
    public var dest: String
    public var note: String
    public init(category: String, amount: Double, date: String, dest: String, note: String) {
        self.category = category
        self.amount = amount
        self.date = date
        self.dest = dest
        self.note = note
    }
}
