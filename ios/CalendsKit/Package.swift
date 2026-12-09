// swift-tools-version:5.9
// CalendsKit：iOS App 的数据模型、接口客户端和格式化，不依赖 UIKit/SwiftUI，可在 Linux 上 `swift test`。
import PackageDescription

let package = Package(
    name: "CalendsKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "CalendsKit", targets: ["CalendsKit"])],
    targets: [
        .target(name: "CalendsKit"),
        .testTarget(name: "CalendsKitTests", dependencies: ["CalendsKit"]),
    ]
)
