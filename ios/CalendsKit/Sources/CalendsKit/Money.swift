import Foundation

/// 金额显示与输入，规则同 shared/format.ts 的 currencyDecimals / displayCurrencyDecimals
public enum Money {
    /// 与 shared/format.ts 的 ZERO_DECIMALS 相同：这些币种金额只能是整数，其余最多两位小数
    static let zeroDecimals: Set<String> = ["JPY", "KRW", "VND", "IDR", "CLP", "HUF", "TWD", "PYG", "MGA", "BIF"]

    /// 服务端校验金额用的小数位；输入框据此限制
    public static func inputDecimals(_ currency: String) -> Int { zeroDecimals.contains(currency) ? 0 : 2 }

    /// 显示用：列表里的币种 0 位，系统认为没有辅币的（如 ISK）也 0 位，其余 2 位
    public static func displayDecimals(_ currency: String) -> Int {
        if zeroDecimals.contains(currency) { return 0 }
        let f = NumberFormatter()
        f.numberStyle = .currency
        f.currencyCode = currency
        return f.maximumFractionDigits == 0 ? 0 : 2
    }

    public static func format(_ amount: Double, _ currency: String, locale: Locale = .current, signed: Bool = false) -> String {
        let f = NumberFormatter()
        f.numberStyle = .currency
        f.locale = locale
        f.currencyCode = currency
        let d = displayDecimals(currency)
        f.minimumFractionDigits = d
        f.maximumFractionDigits = d
        if signed { f.positivePrefix = "+" + f.positivePrefix }
        return f.string(from: NSNumber(value: amount)) ?? "\(currency) \(amount)"
    }

    /// 解析输入框里的金额：接受「12.5」「12,5」「1,234.5」；超出币种小数位、非数字或为 0 时返回 nil
    public static func parse(_ text: String, currency: String) -> Double? {
        var s = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: " ", with: "")
        guard !s.isEmpty else { return nil }
        // 只有一个逗号且其后 1–2 位时当作小数点（欧洲写法），否则逗号是千分位
        if !s.contains("."), let r = s.range(of: ","), s.filter({ $0 == "," }).count == 1, s.distance(from: r.upperBound, to: s.endIndex) <= 2 {
            s.replaceSubrange(r, with: ".")
        } else {
            s = s.replacingOccurrences(of: ",", with: "")
        }
        guard s.range(of: #"^-?\d+(\.\d+)?$"#, options: .regularExpression) != nil, let d = Decimal(string: s, locale: Locale(identifier: "en_US_POSIX")) else { return nil }
        let decimals = s.split(separator: ".").dropFirst().first?.count ?? 0
        guard decimals <= inputDecimals(currency), d != 0 else { return nil }
        return NSDecimalNumber(decimal: d).doubleValue
    }
}
