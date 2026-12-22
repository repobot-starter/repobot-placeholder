import { authEndpoint } from "@base/core"
import { describe, expect, it } from "vitest"

// One address: a deployed app signs in at its own site, <site>/auth/...
// (the site router's auth door), as it calls <site>/api/.... Only without a
// site origin (a local build against the emulator) is the auth function
// beside GraphQL used.

const GRAPHQL = "https://us-central1-proj.cloudfunctions.net/rides_dev__graphql__request__api"
const BESIDE = "https://us-central1-proj.cloudfunctions.net/rides_dev__auth__request__api"

describe("authEndpoint", () => {
    it("is <site>/auth when the app runs on its site", () => {
        expect(authEndpoint({ siteOrigin: "https://rides-dev.sites.spaceboy.ai", graphqlUrl: GRAPHQL })).toBe(
            "https://rides-dev.sites.spaceboy.ai/auth",
        )
        expect(authEndpoint({ siteOrigin: "https://rides.example/", graphqlUrl: GRAPHQL })).toBe(
            "https://rides.example/auth",
        )
    })

    it("falls back to the auth function beside GraphQL without a site origin", () => {
        for (const siteOrigin of [
            undefined,
            "",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "https://localhost:5173",
        ]) {
            expect(authEndpoint({ siteOrigin, graphqlUrl: GRAPHQL }), String(siteOrigin)).toBe(BESIDE)
        }
    })

    it("falls back on a Firebase Hosting site (no auth door there)", () => {
        expect(authEndpoint({ siteOrigin: "https://rides-dev.web.app", graphqlUrl: GRAPHQL })).toBe(BESIDE)
        expect(authEndpoint({ siteOrigin: "https://rides-dev.firebaseapp.com", graphqlUrl: GRAPHQL })).toBe(
            BESIDE,
        )
    })
})
