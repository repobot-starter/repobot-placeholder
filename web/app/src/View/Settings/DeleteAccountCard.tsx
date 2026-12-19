import { ApolloError, gql, useMutation } from "@apollo/client"
import { Button, Input, Label } from "@ui"
import React, { useState } from "react"
import { runtime } from "../../Config/Runtime"
import * as styles from "./SettingsPage.styles.css"

// The document lives here (not in src/Graphql/Operations) so a project
// refreshed onto this kernel gets the card without regenerating its hooks;
// the API is deleteMyAccount in Graphql/Core/Identity/User.gql.
const DELETE_MY_ACCOUNT = gql`
    mutation SettingsDeleteMyAccount($input: DeleteMyAccountInput!) {
        deleteMyAccount(input: $input)
    }
`

/** What the person types to confirm. */
const CONFIRM_WORD = "delete"

/**
 * In-app account deletion (App Store guideline 5.1.1(v); docs/auth.md,
 * "Deleting an account"). The person types "delete" to confirm; the API
 * deletes their data and signs them out everywhere, then this device signs
 * out too. The API asks for a sign-in in the last 10 minutes
 * (FAILED_PRECONDITION): offer to sign in again.
 */
export function DeleteAccountCard(): React.ReactElement {
    const [deleteMyAccount] = useMutation(DELETE_MY_ACCOUNT)
    const [open, setOpen] = useState(false)
    const [typed, setTyped] = useState("")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string>()
    const [needsSignIn, setNeedsSignIn] = useState(false)

    const confirmDelete = async (): Promise<void> => {
        setError(undefined)
        setNeedsSignIn(false)
        setBusy(true)
        try {
            await deleteMyAccount({ variables: { input: { confirm: true } } })
            // Every session already ended on the server; clear this one.
            await runtime.authClient.signOut()
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The account could not be deleted.")
            setNeedsSignIn(
                caught instanceof ApolloError &&
                    caught.graphQLErrors.some(
                        (entry) =>
                            entry.extensions?.code === "FAILED_PRECONDITION" &&
                            /sign in again/i.test(entry.message),
                    ),
            )
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className={styles.card} aria-label="Delete account">
            <div className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>Delete account</h2>
            </div>
            <p className={styles.cardDescription}>
                Permanently delete your account and your data, and sign out on every device. If other people
                are in your team, their data stays with them. This cannot be undone.
            </p>
            {open ? (
                <form
                    className={styles.passwordForm}
                    onSubmit={(event) => {
                        event.preventDefault()
                        void confirmDelete()
                    }}
                >
                    <Label htmlFor="settings-delete-account-confirm">Type {CONFIRM_WORD} to confirm</Label>
                    <Input
                        id="settings-delete-account-confirm"
                        autoComplete="off"
                        value={typed}
                        onChange={(event) => setTyped(event.target.value)}
                    />
                    <div className={styles.actionsRow}>
                        <Button
                            type="submit"
                            variant="danger"
                            disabled={busy || typed.trim().toLowerCase() !== CONFIRM_WORD}
                        >
                            {busy ? "Deleting…" : "Delete my account"}
                        </Button>
                        <Button
                            type="button"
                            variant="secondary"
                            disabled={busy}
                            onClick={() => {
                                setOpen(false)
                                setTyped("")
                                setError(undefined)
                            }}
                        >
                            Cancel
                        </Button>
                    </div>
                </form>
            ) : (
                <div className={styles.actionsRow}>
                    <Button variant="danger" onClick={() => setOpen(true)}>
                        Delete account…
                    </Button>
                </div>
            )}
            {error !== undefined ? <p className={styles.errorMessage}>{error}</p> : null}
            {needsSignIn ? (
                <div className={styles.actionsRow}>
                    <Button variant="secondary" onClick={() => void runtime.authClient.signOut()}>
                        Sign in again
                    </Button>
                </div>
            ) : null}
        </section>
    )
}
