import CalendsKit
import SwiftUI

/// 记一笔 / 修改一笔花费。金额按类别币种校验；保存失败时显示服务端的原因，不关闭表单
@MainActor
struct EntryForm: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let entry: BudgetEntry?

    @State private var categoryId: String
    @State private var amount: String
    @State private var date: Date
    @State private var note: String
    @State private var refund: Bool
    @State private var busy = false
    @State private var error: String?
    @State private var confirmDelete = false
    @FocusState private var amountFocused: Bool

    init(entry: BudgetEntry?, categoryId: String?) {
        self.entry = entry
        _categoryId = State(initialValue: categoryId ?? "")
        _amount = State(initialValue: entry.map { Self.plain(abs($0.amount)) } ?? "")
        _date = State(initialValue: entry.flatMap { Month.dayDate($0.date) } ?? Date())
        _note = State(initialValue: entry?.note ?? "")
        _refund = State(initialValue: (entry?.amount ?? 0) < 0)
    }

    /// 编辑时回填的金额：不带千分位和货币符号
    static func plain(_ v: Double) -> String {
        let f = NumberFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.maximumFractionDigits = 2
        f.minimumFractionDigits = 0
        return f.string(from: NSNumber(value: v)) ?? String(v)
    }

    private var categories: [BudgetCategory] {
        guard let v = model.view else { return [] }
        // 编辑旧花费时，它的类别即使已停用也要能选中
        var list = v.activeCategories
        if let c = v.category(categoryId), !list.contains(where: { $0.id == c.id }) { list.append(c) }
        return list
    }

    private var category: BudgetCategory? { model.view?.category(categoryId) }

    private var parsed: Double? { category.flatMap { Money.parse(amount, currency: $0.currency) }.map { abs($0) } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack {
                        Text(category?.currency ?? "").foregroundStyle(.secondary)
                        TextField("0", text: $amount)
                            .keyboardType(.decimalPad)
                            .font(.largeTitle.weight(.semibold))
                            .focused($amountFocused)
                    }
                    Picker("Category", selection: $categoryId) {
                        ForEach(categories) { Text($0.label).tag($0.id) }
                    }
                    Toggle("Refund", isOn: $refund)
                }
                Section {
                    DatePicker("Date", selection: $date, displayedComponents: .date)
                        .environment(\.timeZone, TimeZone(identifier: "UTC")!)
                    TextField("Note", text: $note, axis: .vertical)
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                if entry != nil {
                    Section {
                        Button("Delete expense", role: .destructive) { confirmDelete = true }
                    }
                }
            }
            .navigationTitle(entry == nil ? "Add expense" : "Edit expense")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() } else { Button("Save", action: save).disabled(parsed == nil) }
                }
            }
            .confirmationDialog("Delete this expense?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive, action: delete)
            }
            .onAppear {
                if categoryId.isEmpty || category == nil {
                    let list = categories
                    categoryId = list.first(where: { $0.id == model.lastCategoryId })?.id ?? list.first?.id ?? ""
                }
                if entry == nil {
                    // 新记一笔默认记在账本时区的今天；查看过去月份时也是今天
                    if let today = model.view?.today, let d = Month.dayDate(today) { date = d }
                    amountFocused = true
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func save() {
        guard let value = parsed, category != nil else { return }
        let input = EntryInput(category: categoryId, amount: refund ? -value : value, date: Month.dayString(date), note: note.trimmingCharacters(in: .whitespacesAndNewlines))
        run { try await model.save(entry: entry?.id, input) }
    }

    private func delete() {
        guard let id = entry?.id else { return }
        run { try await model.delete(entry: id) }
    }

    private func run(_ op: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await op()
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
