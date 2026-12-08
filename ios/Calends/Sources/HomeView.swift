import CalendsKit
import SwiftUI

enum EditTarget: Identifiable {
    case newEntry(categoryId: String?)
    case entry(BudgetEntry)
    case newTransfer
    case transfer(BudgetTransfer)

    var id: String {
        switch self {
        case let .newEntry(c): return "new-entry-\(c ?? "")"
        case let .entry(e): return "entry-\(e.id)"
        case .newTransfer: return "new-transfer"
        case let .transfer(x): return "transfer-\(x.id)"
        }
    }
}

/// 记账首页：该月各币种合计、各类别结余、当月流水和转出
@MainActor
struct HomeView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var editing: EditTarget?
    @State private var confirmSignOut = false
    @State private var actionError: String?

    var body: some View {
        NavigationStack {
            content
                .navigationTitle(model.month.map { Month.label($0) } ?? String(localized: "Budget"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .refreshable { await model.load() }
                .task { if model.view == nil { await model.load() } }
                .sheet(item: $editing) { target in
                    switch target {
                    case let .newEntry(c): EntryForm(entry: nil, categoryId: c)
                    case let .entry(e): EntryForm(entry: e, categoryId: e.categoryId)
                    case .newTransfer: TransferForm(transfer: nil)
                    case let .transfer(x): TransferForm(transfer: x)
                    }
                }
                .alert("Could not delete", isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text(actionError ?? "")
                }
                .confirmationDialog("Sign out of this server?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                    Button("Sign out", role: .destructive) { Task { await model.signOut() } }
                }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let v = model.view {
            if v.categories.isEmpty {
                ContentUnavailableView {
                    Label("No budget categories", systemImage: "tray")
                } description: {
                    Text("Create categories such as food or rent on the Budget page in the browser, then pull to refresh.")
                } actions: {
                    if let url = webURL { Button("Open in browser") { openURL(url) } }
                }
            } else {
                list(v)
            }
        } else if let err = model.loadError {
            ContentUnavailableView {
                Label("Could not load", systemImage: "exclamationmark.triangle")
            } description: {
                Text(err)
            } actions: {
                Button("Retry") { Task { await model.load() } }
            }
        } else {
            ProgressView()
        }
    }

    private func list(_ v: BudgetView) -> some View {
        List {
            if let err = model.loadError {
                Section {
                    Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }
            if v.month != model.month {
                // 已切换月份但新数据还没到：旧月份的数字不能当成新月份显示
                Section { HStack { Spacer(); ProgressView(); Spacer() } }
            } else {
                Section {
                    ForEach(v.summary.totals, id: \.currency) { TotalCard(total: $0) }
                }
                Section("Categories") {
                    ForEach(v.summary.rows.filter { $0.active || $0.balance != 0 || $0.spent != 0 }, id: \.category.id) { row in
                        Button { editing = .newEntry(categoryId: row.category.id) } label: { CategoryRow(row: row) }
                            .foregroundStyle(.primary)
                    }
                }
                entries(v)
                transfers(v)
            }
        }
    }

    @ViewBuilder
    private func entries(_ v: BudgetView) -> some View {
        let list = v.entriesNewestFirst
        if list.isEmpty {
            Section("Spending") { Text("Nothing recorded this month.").foregroundStyle(.secondary) }
        } else {
            let days = Dictionary(grouping: list, by: \.date)
            ForEach(days.keys.sorted(by: >), id: \.self) { day in
                Section(Month.dayLabel(day)) {
                    ForEach(days[day] ?? []) { e in
                        Button { editing = .entry(e) } label: { EntryRow(entry: e, category: v.category(e.categoryId)) }
                            .foregroundStyle(.primary)
                            .swipeActions {
                                Button("Delete", role: .destructive) { remove { try await model.delete(entry: e.id) } }
                            }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func transfers(_ v: BudgetView) -> some View {
        let list = v.monthTransfers
        if !list.isEmpty {
            Section("Moved out") {
                ForEach(list) { x in
                    Button { editing = .transfer(x) } label: { TransferRow(transfer: x, category: v.category(x.categoryId)) }
                        .foregroundStyle(.primary)
                        .swipeActions {
                            Button("Delete", role: .destructive) { remove { try await model.delete(transfer: x.id) } }
                        }
                }
            }
        }
    }

    private func remove(_ op: @escaping () async throws -> Void) {
        Task {
            do { try await op() } catch { actionError = error.localizedDescription }
        }
    }

    private var webURL: URL? { model.serverURL?.appendingPathComponent("budget") }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Menu {
                Button { editing = .newTransfer } label: { Label("Move out savings", systemImage: "arrow.left.arrow.right") }
                    .disabled(model.view?.categories.isEmpty ?? true)
                if let url = webURL {
                    Button { openURL(url) } label: { Label("Open in browser", systemImage: "safari") }
                }
                Divider()
                Button(role: .destructive) { confirmSignOut = true } label: { Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right") }
            } label: {
                Image(systemName: "ellipsis.circle")
            }
        }
        ToolbarItemGroup(placement: .bottomBar) {
            Button { Task { await model.shiftMonth(-1) } } label: { Image(systemName: "chevron.left") }
                .accessibilityLabel("Previous month")
            Spacer()
            Button("This month") { Task { await model.goToCurrentMonth() } }
                .disabled(model.view.map { model.month == Month.of($0.today) } ?? true)
            Spacer()
            Button { Task { await model.shiftMonth(1) } } label: { Image(systemName: "chevron.right") }
                .accessibilityLabel("Next month")
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button { editing = .newEntry(categoryId: nil) } label: { Image(systemName: "plus") }
                .accessibilityLabel("Add expense")
                .disabled(model.view?.categories.isEmpty ?? true)
        }
    }
}

struct TotalCard: View {
    let total: CurrencyTotal

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Balance").font(.caption).foregroundStyle(.secondary)
            AmountText(amount: total.balance, currency: total.currency).font(.largeTitle.weight(.semibold))
            HStack {
                stat("Left this month", total.monthLeft)
                Spacer()
                stat("Spent", total.spent)
                Spacer()
                stat("Budget", total.allotted)
            }
        }
        .padding(.vertical, 4)
    }

    private func stat(_ title: LocalizedStringKey, _ v: Double) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            AmountText(amount: v, currency: total.currency).font(.subheadline)
        }
    }
}

struct CategoryRow: View {
    let row: CategorySummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(row.category.label)
                Spacer()
                AmountText(amount: row.balance, currency: row.category.currency).fontWeight(.medium)
            }
            if row.allotted > 0 {
                ProgressView(value: min(max(row.spent, 0), row.allotted), total: row.allotted)
                    .tint(row.spent > row.allotted ? .red : .accentColor)
            }
            Text("Spent \(row.spent.money(row.category.currency)) of \(row.allotted.money(row.category.currency))")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .contentShape(Rectangle())
    }
}

struct EntryRow: View {
    let entry: BudgetEntry
    let category: BudgetCategory?

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.note.isEmpty ? (category?.label ?? "—") : entry.note)
                if !entry.note.isEmpty, let category {
                    Text(category.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if let category {
                // 花费是流出：显示为负；退款（负数花费）显示为正
                AmountText(amount: -entry.amount, currency: category.currency, signed: true)
            }
        }
        .contentShape(Rectangle())
    }
}

struct TransferRow: View {
    let transfer: BudgetTransfer
    let category: BudgetCategory?

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(transfer.dest.isEmpty ? (category?.label ?? "—") : "→ \(transfer.dest)")
                Text([category?.label, Month.dayLabel(transfer.date)].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if let category { Text(transfer.amount.money(category.currency)).monospacedDigit() }
        }
        .contentShape(Rectangle())
    }
}
