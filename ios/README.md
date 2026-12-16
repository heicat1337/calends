# Calends for iOS

A native SwiftUI bookkeeping client for a self-hosted Calends server (Docker or Cloudflare). It covers the daily-budget flow; subscriptions and settings stay in the web app. How it talks to the server is described in [ARCHITECTURE.md](../ARCHITECTURE.md#billing-and-historical-truth) (daily budget section).

## What it does

- Sign in with the server address and the owner password. The session is stored in the Keychain and lasts 180 days; the iPhone appears under Settings → Security as a signed-in device, where it can be revoked.
- Month view: balance, amount left this month, spending and allowance per currency; per-category balance and progress; expenses grouped by day; savings moved out.
- Tap a category to record an expense in it; `+` records one in the last-used category. Tap an expense or transfer to edit it; swipe to delete.
- Move savings out of a category (or back in) from the `⋯` menu.
- English and Simplified Chinese.

Not yet: passkey sign-in, creating or editing categories (use the web Budget page), widgets, Siri/Shortcuts actions, offline entry. Plain `http://` works only for local-network addresses; use HTTPS for anything reachable from the internet.

## Layout

| Path                                     | Contents                                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [CalendsKit/](CalendsKit/)               | Swift package without UIKit/SwiftUI: JSON models, API client, month and amount helpers, tests.        |
| [Calends/Sources/](Calends/Sources/)     | SwiftUI app: app state, Keychain, sign-in, month view and forms.                                      |
| [Calends/Resources/](Calends/Resources/) | `Localizable.strings` (English keys, `zh-Hans` translations).                                         |
| [project.yml](project.yml)               | [XcodeGen](https://github.com/yonaskolb/XcodeGen) spec; the `.xcodeproj` is generated, not committed. |

## Build and run

Requires macOS with Xcode 16 or later.

```sh
brew install xcodegen
cd ios
xcodegen
open Calends.xcodeproj
```

In Xcode choose your team under Signing & Capabilities (or set `DEVELOPMENT_TEAM` in `project.yml`), pick a simulator or your iPhone and run. A free Apple ID can install on your own device for 7 days at a time; TestFlight or longer installs need a paid developer account.

The server must include the `today` and `summary` fields in `GET /api/budget` (added together with this app). Older servers make the app report that the reply could not be read.

## Tests

```sh
swift test --package-path ios/CalendsKit
# without a Mac:
docker run --rm -v "$PWD/ios/CalendsKit:/pkg" -w /pkg swift:5.10 swift test
```

The [iOS workflow](../.github/workflows/ios.yml) runs these tests and an unsigned simulator build on macOS for changes under `ios/`.
