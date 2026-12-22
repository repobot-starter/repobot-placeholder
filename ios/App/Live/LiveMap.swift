import MapKit
import SwiftUI

/// One marker on a `LiveMap`. `name` is its stable id, used as is: the
/// marker's `accessibilityIdentifier` and what `fit` and `follow` name. A UI
/// test finds it with
/// `app.descendants(matching: .any).matching(identifier: "courier").firstMatch`.
/// Unique within one map. `name` is never shown or read aloud: `label` is.
struct LiveMapMarker: Identifiable, Equatable {
  var name: String
  var latitude: Double
  var longitude: Double
  /// Read by VoiceOver ("Courier"); without it, "Map marker".
  var label: String?
  var tint: Color = .accentColor

  var id: String { name }
  var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
}

/// A map of named markers that keeps the live ones in view (docs/live.md,
/// "A live map"). Feed it from `live.query` and a moving marker moves across
/// the map:
///
///     LiveMap(markers: [
///       delivery.map { LiveMapMarker(name: "shop", latitude: $0.shop.lat, longitude: $0.shop.lng, tint: .green) },
///       delivery.map { LiveMapMarker(name: "home", latitude: $0.home.lat, longitude: $0.home.lng, tint: .red) },
///       delivery?.courier.map { LiveMapMarker(name: "courier", latitude: $0.lat, longitude: $0.lng) },
///     ])
///     .task(id: id) { for try await r in live.query(Delivery.self, "/api/deliveries/\(id)", on: "deliveries", ids: [id]) { delivery = r } }
///
/// The markers in `fit` (default: all) stay in view: the camera fits them
/// once, then moves only when one nears an edge, so the courier moves on
/// screen. `follow` is for navigation screens only: it keeps one marker
/// centred, so the map moves under it and the marker stays still.
struct LiveMap: View {
  var fit: [String]?
  var follow: String?
  private let markers: [LiveMapMarker]

  @State private var camera: MapCameraPosition = .automatic
  @State private var visible: LiveMapBounds?
  /// Whether a view was chosen for real markers yet: until then every update
  /// fits, since `live.query`'s markers arrive after the map appears.
  @State private var chosen = false

  init(fit: [String]? = nil, follow: String? = nil, markers: [LiveMapMarker?]) {
    self.fit = fit
    self.follow = follow
    self.markers = markers.compactMap { $0 }
  }

  var body: some View {
    Map(position: $camera) {
      ForEach(markers) { marker in
        Annotation(marker.label ?? "", coordinate: marker.coordinate, anchor: .center) {
          Circle()
            .fill(marker.tint)
            .frame(width: 18, height: 18)
            .overlay(Circle().stroke(.white, lineWidth: 3))
            .shadow(radius: 2)
            .accessibilityElement()
            .accessibilityLabel(marker.label ?? "Map marker")
            .accessibilityIdentifier(marker.name)
        }
        .annotationTitles(.hidden)
      }
    }
    .animation(.easeInOut(duration: 0.6), value: markers)
    .onMapCameraChange(frequency: .onEnd) { context in visible = LiveMapBounds(context.region) }
    .onAppear { move() }
    .onChange(of: markers) { move() }
  }

  private func move() {
    let first = !chosen
    let change = LiveMapRule.next(markers: markers, current: first ? nil : visible, follow: follow, fit: fit)
    guard let region = change?.region(keepingSpanOf: visible) else { return }
    chosen = true
    if first {
      camera = .region(region)
    } else {
      withAnimation(.easeInOut(duration: 0.6)) { camera = .region(region) }
    }
  }
}

struct LiveMapBounds: Equatable {
  var south: Double
  var west: Double
  var north: Double
  var east: Double

  init(south: Double, west: Double, north: Double, east: Double) {
    self.south = south
    self.west = west
    self.north = north
    self.east = east
  }

  init(_ region: MKCoordinateRegion) {
    self.init(
      south: region.center.latitude - region.span.latitudeDelta / 2,
      west: region.center.longitude - region.span.longitudeDelta / 2,
      north: region.center.latitude + region.span.latitudeDelta / 2,
      east: region.center.longitude + region.span.longitudeDelta / 2)
  }
}

enum LiveMapChange: Equatable {
  case center(latitude: Double, longitude: Double)
  case fit(LiveMapBounds)

  /// The region to show: a fit shows its (already padded) bounds; a centre keeps the current zoom.
  func region(keepingSpanOf current: LiveMapBounds?) -> MKCoordinateRegion {
    switch self {
    case .center(let latitude, let longitude):
      let span = current.map {
        MKCoordinateSpan(latitudeDelta: $0.north - $0.south, longitudeDelta: $0.east - $0.west)
      }
      return MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: latitude, longitude: longitude),
        span: span.flatMap { $0.latitudeDelta < 0.2 ? $0 : nil } ?? MKCoordinateSpan(latitudeDelta: 0.02, longitudeDelta: 0.02))
    case .fit(let bounds):
      return MKCoordinateRegion(
        center: CLLocationCoordinate2D(
          latitude: (bounds.north + bounds.south) / 2, longitude: (bounds.east + bounds.west) / 2),
        span: MKCoordinateSpan(
          latitudeDelta: max(bounds.north - bounds.south, 0.01),
          longitudeDelta: max(bounds.east - bounds.west, 0.01)))
    }
  }
}

/// The view rule, the same on web (`liveMapRule.ts`) and Android (`LiveMap.kt`).
enum LiveMapRule {
  /// The share of the view kept clear at each edge before the camera moves.
  static let edgeMargin = 0.1
  /// A fit pads the markers' bounds by this share of their span on every side, so
  /// after a fit each marker sits at least 0.25 / 1.5 = 17% from an edge, well
  /// inside `edgeMargin`: the next update never refits. MapKit only adds room.
  static let fitPadding = 0.25

  static func next(
    markers: [LiveMapMarker], current: LiveMapBounds?, follow: String? = nil, fit: [String]? = nil
  ) -> LiveMapChange? {
    if let follow, let followed = markers.first(where: { $0.name == follow }) {
      return .center(latitude: followed.latitude, longitude: followed.longitude)
    }
    let kept = fit.map { names in markers.filter { names.contains($0.name) } } ?? markers
    guard let bounds = bounds(of: kept) else { return nil }
    if let current, kept.allSatisfy({ inside(current, latitude: $0.latitude, longitude: $0.longitude) }) {
      return nil
    }
    return .fit(padded(bounds))
  }

  static func padded(_ bounds: LiveMapBounds) -> LiveMapBounds {
    let lat = (bounds.north - bounds.south) * fitPadding
    let lng = (bounds.east - bounds.west) * fitPadding
    return LiveMapBounds(
      south: bounds.south - lat, west: bounds.west - lng, north: bounds.north + lat, east: bounds.east + lng)
  }

  static func bounds(of markers: [LiveMapMarker]) -> LiveMapBounds? {
    guard let first = markers.first else { return nil }
    var bounds = LiveMapBounds(
      south: first.latitude, west: first.longitude, north: first.latitude, east: first.longitude)
    for marker in markers {
      bounds.south = min(bounds.south, marker.latitude)
      bounds.north = max(bounds.north, marker.latitude)
      bounds.west = min(bounds.west, marker.longitude)
      bounds.east = max(bounds.east, marker.longitude)
    }
    return bounds
  }

  static func inside(_ view: LiveMapBounds, latitude: Double, longitude: Double) -> Bool {
    let latPad = (view.north - view.south) * edgeMargin
    let lngPad = (view.east - view.west) * edgeMargin
    return latitude >= view.south + latPad && latitude <= view.north - latPad
      && longitude >= view.west + lngPad && longitude <= view.east - lngPad
  }
}
