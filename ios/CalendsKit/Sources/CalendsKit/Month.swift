import Foundation

/// 月份字符串（YYYY-MM）的加减，和 shared/budget.ts 的 addMonth 一致
public enum Month {
    public static func of(_ day: String) -> String { String(day.prefix(7)) }

    public static func add(_ month: String, _ n: Int) -> String {
        let parts = month.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 2 else { return month }
        let i = parts[0] * 12 + (parts[1] - 1) + n
        let y = Int((Double(i) / 12).rounded(.down))
        let m = i - y * 12 + 1
        return String(format: "%04d-%02d", y, m)
    }

    static let utc: TimeZone = TimeZone(identifier: "UTC")!

    /// 「2026年12月」/「December 2026」：按日历计算，不受设备时区影响
    public static func label(_ month: String, locale: Locale = .current) -> String {
        guard let date = dayDate("\(month)-01") else { return month }
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = utc
        f.setLocalizedDateFormatFromTemplate("yMMMM")
        return f.string(from: date)
    }

    /// 「12月9日 周三」：流水分组标题
    public static func dayLabel(_ day: String, locale: Locale = .current) -> String {
        guard let date = dayDate(day) else { return day }
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = utc
        f.setLocalizedDateFormatFromTemplate("MMMdEEE")
        return f.string(from: date)
    }

    /// YYYY-MM-DD ↔ Date（UTC 零点，只用于日期选择器和显示）
    public static func dayDate(_ day: String) -> Date? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = utc
        f.dateFormat = "yyyy-MM-dd"
        return f.date(from: day)
    }

    public static func dayString(_ date: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = utc
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: date)
    }
}
