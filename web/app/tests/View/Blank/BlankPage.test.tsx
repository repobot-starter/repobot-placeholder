import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import BlankPage, { blankAppName, blankConsoleUrl } from "../../../src/View/Blank/BlankPage"

describe("BlankPage (blank starter)", () => {
    it("says what this is: the app's name, that it is live, and what to do next", () => {
        render(<BlankPage />)
        expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(blankAppName())
        expect(screen.getByText("Live on Spaceboy. Tell your agent what to build.")).toBeTruthy()
        const link = screen.getByRole("link", { name: "Open the project in the console" })
        expect(link.getAttribute("href")).toMatch(/^https:\/\/(dev\.)?spaceboy\.ai\/projects$/)
    })

    it("names the app from its Spaceboy site host when no siteName is set", () => {
        expect(blankAppName("dog-doobies.sites.spaceboy.ai")).toBe("Dog Doobies")
        expect(blankAppName("dog-doobies.dev-sites.spaceboy.ai")).toBe("Dog Doobies")
        expect(blankAppName("localhost")).toBe("Your app")
    })

    it("links development sites to the development console", () => {
        expect(blankConsoleUrl("dog-doobies.dev-sites.spaceboy.ai")).toBe("https://dev.spaceboy.ai/projects")
        expect(blankConsoleUrl("dog-doobies.sites.spaceboy.ai")).toBe("https://spaceboy.ai/projects")
    })
})
