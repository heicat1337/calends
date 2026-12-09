import SwiftUI

@main
struct CalendsApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            Group {
                if model.signedIn {
                    HomeView()
                } else {
                    LoginView()
                }
            }
            .environment(model)
        }
    }
}
