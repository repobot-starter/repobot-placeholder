# Clients: scripts, bots and desktop apps

Anything that speaks HTTPS can call the app's GraphQL API: a Node or Python
script, a CLI, a chat bot, a cron job, a kiosk, a desktop shell. It
authenticates with a **personal access token**, and TypeScript callers get a
**typed client** generated from the same schema as the API.

## Personal access tokens

A token (`sbat_` followed by 43 characters) belongs to one app user. A request
that sends it as `Authorization: Bearer sbat_...` runs **as that user**: the
same `userId` and account, so every rule in `docs/authorization.md`
(`ownData`, `accountData`, `memberOnly`, `workspaceShared`, `operatorOnly`,
`publicField`) applies exactly as it does in the app. A token never reaches
more than its user can reach.

On top of the user's access:

- **Read-only** tokens are refused on every mutation (HTTP 403,
  `PERMISSION_DENIED`), public mutations included.
- **No operator role** unless an operator creates the token with
  `operator: true`. Even then it is an operator only while its user is still
  listed in `OPERATOR_EMAILS`.
- **Expiry:** 90 days by default, 1 to 365 days. Revoked or expired tokens
  answer 401 (`UNAUTHENTICATED`).
- **Shown once.** Only the SHA-256 of the secret is stored, so a lost token
  cannot be recovered. Revoke it and create another.
- **Audited.** Creating and revoking a token are recorded, and so is its use
  (at most once every 15 minutes per token, which also updates "last used"),
  with the caller's IP address and User-Agent (cut to 256 characters). The
  last ones show in Settings → Access tokens and as `lastUsedIp` /
  `lastUsedUserAgent`. The records are in `auth_access_token_events` and in
  the function logs (`auth.access_token.*`). Through the Spaceboy site
  router the IP is the one the router signed (`x-spaceboy-client-ip`,
  verified with `SERVING_CLIENT_IP_KEY`). Otherwise it is the rightmost
  `X-Forwarded-For` entry (the address Google's front end saw), never one the
  caller wrote. `TRUSTED_PROXY_HOPS` (default 0) counts extra proxy hops.
  Leave this at 0 on Spaceboy-hosted environments. Do not raise it unless the function's direct URL is closed to the public; otherwise callers can spoof the recorded IP.
- **Independent of sign-in sessions.** A token is not a refresh token. Any
  number of processes can use one at the same time, and using it never
  rotates or replays a refresh token. So, unlike a copied session, it can
  never trip the refresh-reuse check that signs the person out on every
  device. Each token records the sign-in session it was created from. If
  that check fires for a session (a stolen refresh token, or a benign race
  between two of the person's own tabs), the tokens created from that
  session are revoked; tokens created from the person's other sessions keep
  working. Tokens created before sessions were recorded are revoked whenever
  the check fires for that user. When sign-in revokes every session to
  protect the account, every token goes too. A bot still gets its own user.
- **Revoked when the password changes.** Changing or resetting the password
  revokes every token of that user.
- **Emailed.** Every new token sends its owner an email with its name,
  access and expiry, and a link to Settings → Access tokens.
- **Recent sign-in.** A read-write token, or any token longer than 30 days,
  needs the caller's own session to have signed in (emailed code, password or
  provider, after two-factor when on) within the last 10 minutes; otherwise
  `createAccessToken` answers `FAILED_PRECONDITION`, and the app sends the
  person through sign-in again. A sign-in on another device never counts, so
  a stale stolen session cannot ride the owner's fresh one. A short read-only
  token needs none. Refreshing a session does not count as signing in.
- A token cannot create tokens. Sign in (a session) to create one.

### Create, list and revoke

- **In the app:** Settings → Access tokens.
- **From the API**, as a signed-in user:

```graphql
mutation {
    createAccessToken(input: { name: "nightly export", expiresInDays: 30, readOnly: true }) {
        secret # shown once
        accessToken {
            id
            expiresTime
        }
    }
}
query {
    accessTokens {
        id
        name
        displayPrefix
        readOnly
        status
        lastUsedTime
        lastUsedIp
        lastUsedUserAgent
        expiresTime
    }
}
mutation {
    revokeAccessToken(input: { objectId: "aatk_..." }) {
        status
    }
}
```

- **From the CLI on development:** `spaceboy app token create --name "my script"`
  (add `--read-only`, `--days 30`, or `--persona <name>` to mint for a test
  persona), plus `spaceboy app token list` and `spaceboy app token revoke <id>`.
  A test persona's token works only on development and lasts at most 7 days
  (1 day when the persona is an operator). For a real user, the CLI uses the
  kept `spaceboy app signin` session; sign in again first when it is more
  than 10 minutes old.

Keep a token like a password: in an environment variable or the OS keychain,
never in git. The `sbat_` prefix lets secret scanners find leaked tokens.

### Bots get their own user

A bot, kiosk or integration gets a **dedicated user**, never a person's
session or token. Sign up an address for it (for example
`orders-bot@yourcompany.com`), have an owner invite it into the account it
should work in (Team page), create a token while signed in as the bot (as
narrow as works: read-only for a dashboard or kiosk), then sign the bot out.
Then:

- everything the bot does is attributable to the bot, not to a person;
- removing the bot from the team, or revoking its token, stops it without
  touching anyone else;
- a person's sign-in trouble (and the sign-out-everywhere rule) never
  reaches the bot, because the bot has no sessions in use.

Never copy a refresh token out of a browser or a phone. Each refresh token
works once, and when two processes share one, the second refresh looks like
theft and signs the person out everywhere.

## The typed client (`client/`)

`client/` is a small TypeScript package generated from the API's schema
(`Graphql/`). It has no browser dependencies and uses the global `fetch`, so it
runs on Node 20+, Bun and Deno. It needs one tiny types-only package,
`@graphql-typed-document-node/core`.

- **Operations** live in `client/operations/*.graphql`. Add the queries and
  mutations your script needs there, then `npm run codegen`. Each one becomes
  a typed `...Document` export. `Identity.graphql` ships `CurrentUser`,
  `UpdateUser` and the access-token operations.
- **Build:** `npm run client:build` writes `client/dist`.
  `npm run client:pack` also writes an installable `client/app-client-0.1.0.tgz`.
  Install it in another project with `npm install ./app-client-0.1.0.tgz`.
- **https only:** `createClient` refuses a plain `http:` URL unless it is
  `localhost`, `127.0.0.1` or `::1`, so a token never crosses a network
  unencrypted. The `token` option always decides the `Authorization` header.
- **Errors:** `request` throws `ClientError` with `status` (HTTP),
  `code` (`UNAUTHENTICATED`, `PERMISSION_DENIED`, `NOT_FOUND`,
  `INVALID_ARGUMENT`, ...) and `errors` (all GraphQL errors). A returned
  value is always complete.

```typescript
// report.ts: `APP_GRAPHQL_URL=... APP_TOKEN=sbat_... npx tsx report.ts`
import { ClientError, createClientFromEnv, CurrentUserDocument, UpdateUserDocument } from "@app/client"

const client = createClientFromEnv() // APP_GRAPHQL_URL + APP_TOKEN

const { currentUser } = await client.request(CurrentUserDocument)
console.log(`Signed in as ${currentUser.email} in ${currentUser.account?.name}`)

try {
    await client.request(UpdateUserDocument, {
        input: {
            objectId: currentUser.id,
            idempotencyKey: crypto.randomUUID(),
            fields: { displayName: "Report bot" },
        },
    })
} catch (error) {
    if (error instanceof ClientError && error.code === "PERMISSION_DENIED") {
        console.log("This token is read-only.")
    } else {
        throw error
    }
}
```

Deno: `deno run --allow-net --allow-env report.ts`, importing from the built
`dist/index.js`. Bun: `bun report.ts`.

### Where the URL comes from

`spaceboy envs --json` prints each environment's `graphqlUrl`. Locally
(`npm run dev:up`) it is the local functions URL in `docs/native-and-clients.md`, "Calling the
backend from a native app". There, create a token with the local dev session
(`npm run dev:token`, then the `createAccessToken` mutation).

## Without TypeScript

Any HTTP client works: POST JSON `{"query", "variables"}` with the bearer
header.

```bash
curl -s "$APP_GRAPHQL_URL" \
  -H "Authorization: Bearer $APP_TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"{ currentUser { id email } }"}'
```

```python
import json, os, urllib.request

def gql(query, variables=None):
    request = urllib.request.Request(
        os.environ["APP_GRAPHQL_URL"],
        data=json.dumps({"query": query, "variables": variables or {}}).encode(),
        headers={"Authorization": f"Bearer {os.environ['APP_TOKEN']}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request) as response:
        body = json.load(response)
    if body.get("errors"):
        raise RuntimeError(body["errors"][0]["message"])
    return body["data"]

print(gql("{ currentUser { id email } }"))
```

For a typed client in another language, point its GraphQL code generator at
the `.gql` files under `Graphql/` (Python: `ariadne-codegen`; Go: `genqlient`;
C#: `StrawberryShake`; Kotlin/Swift: Apollo, as `android/` and `ios/` do).

## Desktop apps

**Installable web app (no wrapper needed).** The web app ships a manifest
(`/manifest.webmanifest`, built by `web/design-system/src/theme/webManifest.ts`), so
Chrome and Edge offer "Install app" on desktop and Android, and Safari offers
"Add to Home Screen" / "Add to Dock". It opens in its own window with the
sign-in and session of the site. The name is the app's single name setting
(`marketing.siteName`, else `VITE_APP_NAME`), the theme colour is
`brand.primary` in `repobot.theme.json`, and the icons are `icon-192.png` and
`icon-512.png` in `web/app/public/`, rewritten by `npm run brand:generate`
with the favicons. `start_url` and `scope` are `/`, correct for every hosted
development and production site. There is no fetch-caching service worker, so
no authenticated response is ever stored offline.

A desktop shell (Tauri, Electron) that wraps the web app signs in like the web
app and keeps the session in the OS keychain, not in webview storage. A
desktop tool that only automates work for its user (a sync agent, a menu-bar
utility) uses a personal access token instead, kept in the keychain.
