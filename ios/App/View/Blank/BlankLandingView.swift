import SwiftUI

/// Home surface for the `blank` (no template) pack — the native twin of the
/// web `BlankPage`: the app's name, that it is live, and what to do next.
/// Purely static: blank projects have no backend, so this view never
/// touches stores or the network. The sparkle and "Chat with
/// the agent to start creating" it showed until December 2026 read to
/// people as a broken app.
struct BlankLandingView: View {
  /// The app's name (APP_NAME, else Project.xcconfig APP_DISPLAY_NAME), as
  /// the kernel shell titles it.
  var appName: String = appConfig.appName

  // One Bit: black, bone, lime (the blank pack owns its palette, as on web).
  private let ground = Color(red: 10 / 255, green: 10 / 255, blue: 9 / 255)
  private let bone = Color(red: 236 / 255, green: 232 / 255, blue: 219 / 255)
  private let lime = Color(red: 198 / 255, green: 244 / 255, blue: 50 / 255)

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        Text(appName)
          .font(.system(size: 34, weight: .semibold, design: .monospaced))
          .foregroundStyle(bone)
        Rectangle()
          .fill(lime)
          .frame(width: 14, height: 30)
      }
      Text("Live on Spaceboy. Tell your agent what to build.")
        .font(.system(size: 16, design: .monospaced))
        .foregroundStyle(bone)
    }
    .padding(.horizontal, 24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(ground)
  }
}
