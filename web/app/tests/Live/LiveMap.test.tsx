import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { LiveMap, type LiveMapMarker } from "../../src/Live/LiveMap"
import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
    boundsOf,
    EDGE_MARGIN,
    FIT_PADDING,
    insideView,
    interpolate,
    nextView,
    padded,
} from "../../src/Live/liveMapRule"

afterEach(() => cleanup())

const shop = { name: "shop", lat: 37.7895, lng: -122.3992 }
const home = { name: "home", lat: 37.7656, lng: -122.4214 }
const view = { south: 37.76, west: -122.43, north: 37.8, east: -122.39 }

describe("LiveMap view rule", () => {
    it("fits every marker the first time, padded", () => {
        expect(nextView([shop, home], null)).toEqual({
            kind: "fit",
            bounds: padded({ south: 37.7656, west: -122.4214, north: 37.7895, east: -122.3992 }),
        })
    })

    it("never refits straight after a fit: every fitted marker lands outside the edge margin", () => {
        expect(FIT_PADDING / (1 + 2 * FIT_PADDING)).toBeGreaterThan(EDGE_MARGIN * 1.5)
        const courier = { name: "courier", lat: 37.78, lng: -122.41 }
        for (const markers of [
            [shop, home],
            [shop, home, courier],
            [shop, { ...home, lat: shop.lat }],
        ]) {
            const change = nextView(markers, null)
            if (change?.kind !== "fit") throw new Error("expected a fit")
            for (const marker of markers) expect(insideView(change.bounds, marker)).toBe(true)
            expect(nextView(markers, change.bounds)).toBeNull()
        }
    })

    it("leaves the view alone while the kept markers are inside it, and refits when one leaves", () => {
        const courier = { name: "courier", lat: 37.78, lng: -122.41 }
        expect(
            nextView([shop, home, courier], { south: 37.7, west: -122.5, north: 37.85, east: -122.3 }),
        ).toBeNull()
        const far = { ...courier, lat: 34.15, lng: -118.14 } // Pasadena: off this view
        expect(nextView([shop, home, far], view)?.kind).toBe("fit")
        expect(nextView([shop, home, far], view, { fit: ["shop", "home"] })).toBeNull()
    })

    it("centres a followed marker on every update, and fits until it exists", () => {
        const courier = { name: "courier", lat: 37.78, lng: -122.41 }
        expect(nextView([shop, courier], view, { follow: "courier" })).toEqual({
            kind: "center",
            at: { lat: 37.78, lng: -122.41 },
        })
        expect(nextView([shop], null, { follow: "courier" })?.kind).toBe("fit")
        expect(nextView([], null)).toBeNull()
    })

    it("treats the edge margin as outside, and eases between positions", () => {
        expect(insideView(view, { lat: 37.799, lng: -122.41 })).toBe(false)
        expect(insideView(view, { lat: 37.78, lng: -122.41 })).toBe(true)
        expect(boundsOf([])).toBeNull()
        expect(interpolate(shop, home, 0)).toEqual({ lat: shop.lat, lng: shop.lng })
        expect(interpolate(shop, home, 1)).toEqual({ lat: home.lat, lng: home.lng })
        expect(interpolate(shop, home, 0.5).lat).toBeCloseTo((shop.lat + home.lat) / 2)
    })
})

describe("LiveMap", () => {
    it("gives each marker its name as data-testid, and moves it when its position changes", async () => {
        const markers = (courier?: { lat: number; lng: number }): Array<LiveMapMarker | undefined> => [
            { ...shop, label: "Shop", tone: "success" },
            { ...home, label: "Drop-off", tone: "danger" },
            courier && { name: "courier", ...courier, label: "Courier" },
        ]
        const { rerender } = render(<LiveMap testId="map" markers={markers()} />)
        expect(screen.getByTestId("map").getAttribute("aria-label")).toBe("Map")
        await waitFor(() => expect(screen.getByTestId("shop")).toBeTruthy())
        expect(screen.getByTestId("home").getAttribute("aria-label")).toBe("Drop-off")
        expect(screen.queryByTestId("courier")).toBeNull()

        rerender(<LiveMap testId="map" markers={markers({ lat: 37.7895, lng: -122.3992 })} />)
        const courier = await waitFor(() => screen.getByTestId("courier"))
        expect(courier.getAttribute("role")).toBe("img")
        expect(courier.getAttribute("aria-label")).toBe("Courier")

        rerender(<LiveMap testId="map" markers={markers({ lat: 37.7656, lng: -122.4214 })} />)
        await waitFor(() => expect(screen.getByTestId("courier").getAttribute("data-lat")).toBe("37.7656"))
        expect(screen.getByTestId("courier").getAttribute("data-lng")).toBe("-122.4214")
        expect(screen.getByTestId("map").contains(screen.getByTestId("courier"))).toBe(true)

        rerender(<LiveMap testId="map" markers={markers().slice(0, 1)} />)
        await waitFor(() => expect(screen.queryByTestId("home")).toBeNull())
    })

    describe("on a laid-out map (600 x 400)", () => {
        // happy-dom lays nothing out: give every element a size, and jump instead of easing.
        const sized = (): void => {
            vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600)
            vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
            vi.stubGlobal("matchMedia", (query: string) => ({
                matches: query.includes("reduced-motion"),
                media: query,
            }))
        }
        afterEach(() => {
            vi.restoreAllMocks()
            vi.unstubAllGlobals()
        })

        /** Where the marker is drawn in the map's frame, in pixels (Leaflet's own positions). */
        const onScreen = (testId: string): { x: number; y: number } => {
            type Positioned = HTMLElement & { _leaflet_pos?: { x: number; y: number } }
            const marker = screen.getByTestId(testId) as Positioned
            const pane = document.querySelector(".leaflet-map-pane") as Positioned
            return {
                x: (marker._leaflet_pos?.x ?? NaN) + (pane._leaflet_pos?.x ?? 0),
                y: (marker._leaflet_pos?.y ?? NaN) + (pane._leaflet_pos?.y ?? 0),
            }
        }
        const inFrame = ({ x, y }: { x: number; y: number }): boolean =>
            x >= 0 && x <= 600 && y >= 0 && y <= 400

        // The route points 1, 3 and 5, between shop and drop-off.
        const route = [
            { lat: 37.789517, lng: -122.399233 },
            { lat: 37.77755, lng: -122.4103 },
            { lat: 37.765583, lng: -122.421367 },
        ]
        const delivery = (courier?: { lat: number; lng: number }): Array<LiveMapMarker | undefined> => [
            { ...shop, tone: "success" },
            { ...home, tone: "danger" },
            courier && { name: "courier", ...courier },
        ]

        it("fits markers that arrive after mount, as live.query's do", async () => {
            sized()
            const { rerender } = render(<LiveMap testId="map" markers={[]} />)
            rerender(<LiveMap testId="map" markers={delivery()} />)
            await waitFor(() => expect(screen.getByTestId("home")).toBeTruthy())
            const a = onScreen("shop")
            const b = onScreen("home")
            expect(inFrame(a) && inFrame(b)).toBe(true)
            // Fitted, not left at world zoom where both would share a pixel.
            expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(100)
        })

        it("by default, moves the courier across the map while shop stays put and in view", async () => {
            sized()
            const { rerender } = render(<LiveMap testId="map" markers={delivery()} />)
            await waitFor(() => expect(screen.getByTestId("shop")).toBeTruthy())
            const shopAt = onScreen("shop")
            const seen: Array<{ x: number; y: number }> = []
            for (const point of route) {
                rerender(<LiveMap testId="map" markers={delivery(point)} />)
                await waitFor(() =>
                    expect(screen.getByTestId("courier").getAttribute("data-lat")).toBe(String(point.lat)),
                )
                seen.push(onScreen("courier"))
                expect(inFrame(seen.at(-1)!)).toBe(true)
                // No pan: a map that moved under the courier would move shop too.
                expect(onScreen("shop")).toEqual(shopAt)
            }
            const moved = Math.hypot(seen[2].x - seen[0].x, seen[2].y - seen[0].y)
            expect(moved).toBeGreaterThan(8)
            // South-west: down and to the left.
            expect(seen[2].y).toBeGreaterThan(seen[0].y)
            expect(seen[2].x).toBeLessThan(seen[0].x)
        })

        it("with follow (navigation), keeps the followed marker still and moves the map", async () => {
            sized()
            const { rerender } = render(
                <LiveMap testId="map" follow="courier" markers={delivery(route[0])} />,
            )
            await waitFor(() => expect(screen.getByTestId("courier")).toBeTruthy())
            const first = onScreen("courier")
            rerender(<LiveMap testId="map" follow="courier" markers={delivery(route[2])} />)
            await waitFor(() =>
                expect(screen.getByTestId("courier").getAttribute("data-lat")).toBe(String(route[2].lat)),
            )
            // The pan eases (Leaflet's own animation); wait for it to land.
            await waitFor(
                () => {
                    const last = onScreen("courier")
                    expect(Math.hypot(last.x - first.x, last.y - first.y)).toBeLessThan(2)
                },
                { timeout: 3000 },
            )
        })
    })
})
