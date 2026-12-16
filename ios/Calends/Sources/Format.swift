import CalendsKit
import SwiftUI

extension Double {
    func money(_ currency: String, signed: Bool = false) -> String { Money.format(self, currency, signed: signed) }
}

/// 结余为负时用红色，其余默认色（与网页的 gain/loss 习惯一致的最简版本）
struct AmountText: View {
    let amount: Double
    let currency: String
    var signed = false

    var body: some View {
        Text(amount.money(currency, signed: signed))
            .monospacedDigit()
            .foregroundStyle(amount < 0 ? Color.red : Color.primary)
    }
}
