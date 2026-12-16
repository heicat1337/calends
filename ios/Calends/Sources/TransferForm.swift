import CalendsKit
import SwiftUI

/// 从信封里转出攒下的钱（小荷包、基金……）；金额为正，转回时打开「转回」
@MainActor
struct TransferForm: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let transfer: BudgetTransfer?

    @State private var categoryId: String
    @State private var amount: String
    @State private var date: Date
    @State private var dest: String
    @State private var note: String
    @State private var back: Bool
    @State private var busy = false
    @State private var error: String?
    @State private var confirmDelete = false

    init(transfer: BudgetTransfer?) {
        self.transfer = transfer
        _categoryId = State(initialValue: transfer?.categoryId ?? "")
        _amount = State(initialValue: transfer.map { EntryForm.plain(abs($0.amount)) } ?? "")
        _date = State(initialValue: transfer.flatMap { Month.dayDate($0.date) } ?? Date())
        _dest = State(initialValue: transfer?.dest ?? "")
        _note = State(initialValue: transfer?.note ?? "")
        _back = State(initialValue: (transfer?.amount ?? 0) < 0)
    }

    private var categories: [BudgetCategory] { model.view?.categories ?? [] }
    private var category: BudgetCategory? { model.view?.category(categoryId) }
    private var balance: CategorySummary? { model.view?.summary.rows.first { $0.category.id == categoryId } }
    private var parsed: Double? { category.flatMap { Money.parse(amount, currency: $0.currency) }.map { abs($0) } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Category", selection: $categoryId) {
                        ForEach(categories) { Text($0.label).tag($0.id) }
                    }
                    HStack {
                        Text(category?.currency ?? "").foregroundStyle(.secondary)
                        TextField("0", text: $amount).keyboardType(.decimalPad)
                    }
                    Toggle("Move back in", isOn: $back)
                } footer: {
                    if let b = balance, b.month == model.view?.month {
                        Text("Balance at the end of \(Month.label(b.month)): \(b.balance.money(b.category.currency))")
                    }
                }
                Section {
                    TextField("Destination (e.g. savings, fund)", text: $dest)
                    DatePicker("Date", selection: $date, displayedComponents: .date)
                        .environment(\.timeZone, TimeZone(identifier: "UTC")!)
                    TextField("Note", text: $note, axis: .vertical)
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                if transfer != nil {
                    Section { Button("Delete record", role: .destructive) { confirmDelete = true } }
                }
            }
            .navigationTitle(transfer == nil ? "Move out savings" : "Edit move-out")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() } else { Button("Save", action: save).disabled(parsed == nil) }
                }
            }
            .confirmationDialog("Delete this record?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive, action: delete)
            }
            .onAppear {
                if category == nil { categoryId = model.view?.activeCategories.first?.id ?? categories.first?.id ?? "" }
                if transfer == nil, let today = model.view?.today, let d = Month.dayDate(today) { date = d }
            }
        }
    }

    private func save() {
        guard let value = parsed else { return }
        let input = TransferInput(
            category: categoryId, amount: back ? -value : value, date: Month.dayString(date),
            dest: dest.trimmingCharacters(in: .whitespacesAndNewlines), note: note.trimmingCharacters(in: .whitespacesAndNewlines))
        run { try await model.save(transfer: transfer?.id, input) }
    }

    private func delete() {
        guard let id = transfer?.id else { return }
        run { try await model.delete(transfer: id) }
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
