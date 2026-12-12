import ARKit
import SwiftUI
import UIKit

/// What the device running this build can do. One app binary runs on
/// iPhone, iPad, Mac (Mac Catalyst) and Apple Vision Pro (the iPad app,
/// "Designed for iPad"), so hardware features check here at runtime instead
/// of assuming a phone. Camera surfaces already do: `ArCameraView` renders
/// `CameraUnavailableView` where `supportsArCamera` is false.
enum DeviceSupport {
  /// Built for the Mac (Mac Catalyst). Compile-time: use `#if
  /// targetEnvironment(macCatalyst)` for code that must not exist on Mac.
  static var isMac: Bool {
    #if targetEnvironment(macCatalyst)
    true
    #else
    ProcessInfo.processInfo.isiOSAppOnMac
    #endif
  }

  /// ARKit world tracking: the camera shell (QR scanning, photo capture,
  /// object detection, AR anchors). False on Mac, Vision Pro (the iPad app
  /// gets no ARKit camera there), and the iOS simulator.
  static var supportsArCamera: Bool {
    ARWorldTrackingConfiguration.isSupported
  }

  /// LiDAR scene reconstruction (Pro iPhones and iPads only): raycasts land
  /// on real geometry instead of estimated planes.
  static var supportsLiDAR: Bool {
    ARWorldTrackingConfiguration.supportsSceneReconstruction(.mesh)
  }

  /// Haptics are silent no-ops on iPad, Mac and Vision Pro; never use them
  /// as the only signal that something happened.
  static var supportsHaptics: Bool {
    UIDevice.current.userInterfaceIdiom == .phone
  }
}

/// Shown in place of a camera surface on a device without the ARKit camera
/// (Mac, Vision Pro, simulator), so the feature degrades to a clear message
/// instead of a black view.
struct CameraUnavailableView: View {
  @Environment(\.uiThemeTokens) private var theme

  var body: some View {
    VStack(spacing: theme.spacing.sm) {
      Image(systemName: "camera.metering.unknown")
        .font(.system(size: 36, weight: .regular))
        .foregroundStyle(theme.colors.textSecondary)
      Text("Camera scanning needs an iPhone or iPad")
        .font(theme.typography.font(size: theme.typography.sizes.md, weight: .semibold))
        .foregroundStyle(theme.colors.textPrimary)
      Text(DeviceSupport.isMac ? "This Mac has no AR camera." : "This device has no AR camera.")
        .font(theme.typography.font(size: theme.typography.sizes.sm))
        .foregroundStyle(theme.colors.textSecondary)
    }
    .multilineTextAlignment(.center)
    .padding(theme.spacing.lg)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(theme.colors.appBg)
  }
}

extension View {
  /// Mac only: the smallest window the app allows (the shell's sidebar plus
  /// a usable detail column). No effect on iPhone, iPad or Vision Pro.
  func macWindowSizing(minimum: CGSize = CGSize(width: 900, height: 600)) -> some View {
    #if targetEnvironment(macCatalyst)
    background(MacWindowSizingProbe(minimum: minimum))
    #else
    self
    #endif
  }
}

#if targetEnvironment(macCatalyst)
private struct MacWindowSizingProbe: UIViewRepresentable {
  let minimum: CGSize

  func makeUIView(context: Context) -> ProbeView {
    ProbeView(minimum: minimum)
  }

  func updateUIView(_ uiView: ProbeView, context: Context) {}

  final class ProbeView: UIView {
    let minimum: CGSize

    init(minimum: CGSize) {
      self.minimum = minimum
      super.init(frame: .zero)
      isUserInteractionEnabled = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
      fatalError("init(coder:) is not supported")
    }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      guard let restrictions = window?.windowScene?.sizeRestrictions else { return }
      restrictions.minimumSize = minimum
    }
  }
}
#endif
