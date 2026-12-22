import XCTest
@testable import AppIOS

/// LiveMap's view rule (LiveMapRule): the same cases as web's
/// tests/Live/LiveMap.test.tsx and Android's LiveMapTest.kt.
final class LiveMapTests: XCTestCase {
  private let shop = LiveMapMarker(name: "shop", latitude: 37.7895, longitude: -122.3992)
  private let home = LiveMapMarker(name: "home", latitude: 37.7656, longitude: -122.4214)
  private let view = LiveMapBounds(south: 37.76, west: -122.43, north: 37.8, east: -122.39)

  func testFitsEveryMarkerTheFirstTime() {
    XCTAssertEqual(
      LiveMapRule.next(markers: [shop, home], current: nil),
      .fit(LiveMapRule.padded(LiveMapBounds(south: 37.7656, west: -122.4214, north: 37.7895, east: -122.3992))))
  }

  func testNeverRefitsStraightAfterAFit() {
    XCTAssertGreaterThan(LiveMapRule.fitPadding / (1 + 2 * LiveMapRule.fitPadding), LiveMapRule.edgeMargin * 1.5)
    let courier = LiveMapMarker(name: "courier", latitude: 37.78, longitude: -122.41)
    var flat = home
    flat.latitude = shop.latitude
    for markers in [[shop, home], [shop, home, courier], [shop, flat]] {
      guard case .fit(let bounds) = LiveMapRule.next(markers: markers, current: nil) else {
        return XCTFail("expected a fit")
      }
      // What MapKit is asked to show (at least the bounds; it only adds room).
      let shown = LiveMapBounds(LiveMapChange.fit(bounds).region(keepingSpanOf: nil))
      for marker in markers {
        XCTAssertTrue(LiveMapRule.inside(shown, latitude: marker.latitude, longitude: marker.longitude), marker.name)
      }
      XCTAssertNil(LiveMapRule.next(markers: markers, current: shown))
    }
  }

  func testLeavesTheViewAloneUntilAKeptMarkerLeavesIt() {
    let wide = LiveMapBounds(south: 37.7, west: -122.5, north: 37.85, east: -122.3)
    let courier = LiveMapMarker(name: "courier", latitude: 37.78, longitude: -122.41)
    XCTAssertNil(LiveMapRule.next(markers: [shop, home, courier], current: wide))
    var far = courier
    far.latitude = 34.15
    far.longitude = -118.14
    guard case .fit = LiveMapRule.next(markers: [shop, home, far], current: view) else {
      return XCTFail("a marker off the view refits")
    }
    XCTAssertNil(LiveMapRule.next(markers: [shop, home, far], current: view, fit: ["shop", "home"]))
  }

  func testCentresAFollowedMarkerAndFitsUntilItExists() {
    let courier = LiveMapMarker(name: "courier", latitude: 37.78, longitude: -122.41)
    XCTAssertEqual(
      LiveMapRule.next(markers: [shop, courier], current: view, follow: "courier"),
      .center(latitude: 37.78, longitude: -122.41))
    guard case .fit = LiveMapRule.next(markers: [shop], current: nil, follow: "courier") else {
      return XCTFail("fits until the followed marker exists")
    }
    XCTAssertNil(LiveMapRule.next(markers: [], current: nil))
  }

  func testEdgeMarginCountsAsOutside() {
    XCTAssertFalse(LiveMapRule.inside(view, latitude: 37.799, longitude: -122.41))
    XCTAssertTrue(LiveMapRule.inside(view, latitude: 37.78, longitude: -122.41))
  }

  func testFitRegionContainsItsBounds() {
    let region = LiveMapChange.fit(view).region(keepingSpanOf: nil)
    XCTAssertEqual(region.center.latitude, 37.78, accuracy: 1e-9)
    XCTAssertGreaterThanOrEqual(region.span.latitudeDelta, view.north - view.south)
  }

  /// The camera after LiveMap's rule, given the pushes a live.query delivers; where each
  /// marker lands in a 390 x 300 point frame. The default: no `follow`.
  private func simulate(
    pushes: [(Double, Double)], follow: String? = nil
  ) -> (courier: [CGPoint], shop: [CGPoint]) {
    var visible: LiveMapBounds?
    var chosen = false
    var courier: [CGPoint] = []
    var shopAt: [CGPoint] = []
    func project(_ marker: LiveMapMarker, _ view: LiveMapBounds) -> CGPoint {
      CGPoint(
        x: (marker.longitude - view.west) / (view.east - view.west) * 390,
        y: (view.north - marker.latitude) / (view.north - view.south) * 300)
    }
    // Markers arrive after the map appears: first none, then the delivery, then each push.
    var batches: [[LiveMapMarker]] = [[], [shop, home]]
    for (lat, lng) in pushes {
      batches.append([shop, home, LiveMapMarker(name: "courier", latitude: lat, longitude: lng)])
    }
    for markers in batches {
      if let change = LiveMapRule.next(markers: markers, current: chosen ? visible : nil, follow: follow) {
        visible = LiveMapBounds(change.region(keepingSpanOf: visible))
        chosen = true
      }
      guard let view = visible, let car = markers.first(where: { $0.name == "courier" }) else { continue }
      courier.append(project(car, view))
      shopAt.append(project(shop, view))
    }
    return (courier, shopAt)
  }

  private let route = [(37.789517, -122.399233), (37.77755, -122.4103), (37.765583, -122.421367)]

  func testByDefaultTheCourierMovesOnScreenAndShopStaysInView() {
    let (courier, shopAt) = simulate(pushes: route)
    XCTAssertEqual(courier.count, 3)
    let moved = hypot(courier[2].x - courier[0].x, courier[2].y - courier[0].y)
    XCTAssertGreaterThan(moved, 8, "the courier marker moves on screen")
    XCTAssertGreaterThan(courier[2].y, courier[0].y, "south: down the screen")
    XCTAssertLessThan(courier[2].x, courier[0].x, "west: to the left")
    for point in shopAt + courier {
      XCTAssertTrue((0...390).contains(point.x) && (0...300).contains(point.y), "\(point) in frame")
    }
    XCTAssertEqual(Set(shopAt.map { "\($0)" }).count, 1, "no pan: shop stays put")
  }

  func testFollowKeepsTheCourierStillForNavigation() {
    let (courier, _) = simulate(pushes: route, follow: "courier")
    XCTAssertEqual(courier.count, 3)
    XCTAssertLessThan(hypot(courier[2].x - courier[0].x, courier[2].y - courier[0].y), 1)
  }
}
