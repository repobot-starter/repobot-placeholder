import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect } from "chai"
import express from "express"
import { DEFAULT_MAP_TILES, mapTiles } from "../../src/Services/Live/LiveMapTiles.js"
import { liveQueryRoutes } from "../../src/Services/Live/LiveQueryTicket.js"

/** LiveMap's tile source: MAP_TILES or OpenStreetMap, served at GET /api/_live/map. */
describe("Live map tiles", function () {
    it("defaults to OpenStreetMap, with its attribution", function () {
        expect(mapTiles({})).to.deep.equal(DEFAULT_MAP_TILES)
        expect(DEFAULT_MAP_TILES.attribution).to.contain("OpenStreetMap")
    })

    it("reads MAP_TILES, and falls back on anything malformed", function () {
        const own = { url: "https://tiles.example.com/{z}/{x}/{y}.png", attribution: "© Example" }
        expect(mapTiles({ MAP_TILES: JSON.stringify(own) })).to.deep.equal(own)
        for (const bad of [
            "not json",
            JSON.stringify({ url: "http://tiles.example.com/{z}/{x}/{y}.png", attribution: "x" }),
            JSON.stringify({ url: "https://tiles.example.com/{z}/{x}.png", attribution: "x" }),
            JSON.stringify({ url: own.url, attribution: " " }),
        ]) {
            expect(mapTiles({ MAP_TILES: bad }), bad).to.deep.equal(DEFAULT_MAP_TILES)
        }
    })

    it("serves the tile source on the live routes, to anyone", async function () {
        const app = express()
        app.use("/api", liveQueryRoutes(app))
        const server = createServer(app).listen(0, "127.0.0.1")
        await new Promise((resolve) => server.once("listening", resolve))
        try {
            const { port } = server.address() as AddressInfo
            const response = await fetch(`http://127.0.0.1:${port}/api/_live/map`)
            expect(response.status).to.equal(200)
            expect(await response.json()).to.deep.equal(mapTiles())
        } finally {
            server.close()
        }
    })
})
