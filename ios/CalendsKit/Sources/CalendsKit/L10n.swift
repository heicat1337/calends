import Foundation

/// 包内的提示文字从 App 主 Bundle 的 Localizable.strings 取译文（Calends/zh-Hans.lproj）
func L(_ key: String) -> String {
    NSLocalizedString(key, bundle: .main, comment: "")
}
