import { cleanup, render } from "@testing-library/react"
import React from "react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

/**
 * The contract under test: a full-stack tree pings the analytics function
 * once per route, and a client-only tree (no backend functions deployed)
 * never calls it, so a published static site has no CORS error in the
 * browser console.
 */

const sendPageview = vi.fn()
let clientOnly = false

vi.mock("@base/core", () => ({
    deriveAnalyticsEndpoint: (url: string) =>
        url.replace(/graphql__request__api$/, "analytics__request__api"),
    sendPageview: (endpoint: string, path: string) => sendPageview(endpoint, path),
}))

vi.mock("../../src/Config/deployCapabilities", () => ({
    isClientOnlyDeploy: () => clientOnly,
}))

const { PageviewBeacon } = await import("../../src/Config/PageviewBeacon")

function renderAt(path: string): void {
    render(
        <MemoryRouter initialEntries={[path]}>
            <PageviewBeacon />
        </MemoryRouter>,
    )
}

describe("PageviewBeacon", () => {
    afterEach(() => {
        cleanup()
        sendPageview.mockReset()
        vi.unstubAllEnvs()
    })

    it("pings the analytics function on a full-stack project", () => {
        clientOnly = false
        vi.stubEnv("VITE_GRAPHQL_URL", "https://fn.example/prefix__graphql__request__api")
        renderAt("/pricing")
        expect(sendPageview).toHaveBeenCalledWith(
            "https://fn.example/prefix__analytics__request__api",
            "/pricing",
        )
    })

    it("sends nothing on a client-only project (no backend function exists)", () => {
        clientOnly = true
        vi.stubEnv("VITE_GRAPHQL_URL", "https://fn.example/prefix__graphql__request__api")
        renderAt("/")
        expect(sendPageview).not.toHaveBeenCalled()
    })
})
