import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { AuthCard } from "@base/design-system"
import React from "react"
import { afterEach, describe, expect, it } from "vitest"

/**
 * The first form method in the list is the default sign-in form, on every
 * render: a list that arrives after the first render (the auth API's
 * GET /config, which serves the deploy's repobot.deploy.json authMethods)
 * must still decide it. The phone apps follow the same rule (SignInView on
 * iOS and Android); rideshare rehearsal, 22 Dec 2026: password was listed
 * first, yet the email-code form stayed up.
 */
afterEach(() => cleanup())

const passwordField = (): HTMLElement | null => document.querySelector('input[type="password"]')

describe("AuthCard default form follows the method order", () => {
    it("shows the password form first when password is listed first", () => {
        render(<AuthCard appName="Ride" methods={["password", "email-code"]} />)
        expect(passwordField()).not.toBeNull()
        expect(screen.getByRole("button", { name: "Email me a code instead" })).toBeTruthy()
    })

    it("shows the email-code form first when email-code is listed first, password one tap away", () => {
        render(<AuthCard appName="Ride" methods={["email-code", "password"]} />)
        expect(passwordField()).toBeNull()
        fireEvent.click(screen.getByRole("button", { name: "Use a password instead" }))
        expect(passwordField()).not.toBeNull()
    })

    it("switches to the password form when a later method list puts password first", () => {
        const { rerender } = render(<AuthCard appName="Ride" methods={["email-code", "password"]} />)
        expect(passwordField()).toBeNull()
        rerender(<AuthCard appName="Ride" methods={["password", "email-code"]} />)
        expect(passwordField()).not.toBeNull()
    })
})
