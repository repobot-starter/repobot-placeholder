// The capability cards: the one source for how to call each part of the
// starter. AGENTS.md shows each card's summary (agents-md-render.mjs),
// `spaceboy api <card>` prints the whole card (scripts/agents-md.mjs
// --card), and the website's /docs/agents/api/<card>.md pages render the
// same cards from the platform's byte-for-byte copy of this file. Never
// write a card's facts anywhere else; point at `spaceboy api <card>`.
//
// A card is a pure function of the renderer's inputs (inputsFrom in
// agents-md-render.mjs), so a project's card carries its own password rule,
// sign-in methods and app scheme. No imports: the platform vendors this file.

/**
 * An agent reads only what it uses: `spaceboy api` lists the cards (at most
 * MAX_LIST_CHARS), `spaceboy api <card>` prints the card's section index (at
 * most MAX_INDEX_CHARS, one line per section) and `spaceboy api <card>
 * <section>` one section (at most MAX_SECTION_CHARS). Tests hold every card
 * to these for the fullest project (every capability, both phones).
 */
export const MAX_LIST_CHARS = 800
export const MAX_INDEX_CHARS = 600
export const MAX_SECTION_CHARS = 1500
/**
 * AGENTS.md gives every card but the core ones (CORE_CARDS) one line, and
 * every capability without a card a one-line pointer: each such line, label
 * included, is at most this long, essentials like "never poll" inside it.
 * The guide's total budget is fixed (agents-md-render.mjs
 * MAX_GUIDE_CHARS), so adding a card never means trimming another.
 */
export const MAX_LINE_CHARS = 110
/**
 * The headings of a markdown file, at any level, and GitHub's anchor for one:
 * the one definition every pointer check shares (this repo's and the
 * platform's, which vendors this file).
 */
export function headingsOf(markdown) {
    return [...markdown.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((match) => match[1])
}

export function anchorOf(heading) {
    return heading
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replace(/ /g, "-")
}

/** Cards AGENTS.md carries whole, as part of its fixed core. */
export const CORE_CARDS = ["auth"]

const fence = (language, lines) => ["```" + language, ...lines, "```"]
/** Starts a section of a card's body: `spaceboy api <card> <name>` prints it; `about` is its index line. */
const section = (name, title, about) => ({ section: name, title, about })

/**
 * Every card, in the order AGENTS.md and `spaceboy api` list them.
 * `when(inputs, has)` says whether the project has the capability the card
 * documents; `summary` is the part AGENTS.md carries (none: the card is
 * reached from another card's body), `body` the rest.
 */
export const CARDS = [
    {
        name: "auth",
        title: "Sign-in, test users, who is calling",
        about: "who is calling, test users",
        when: (_inputs, has) => has.has("AUTH"),
        summary: (inputs) => {
            const methods = inputs.authMethods.map((method) => `\`${method}\``).join(", ") || "none"
            const minimum = inputs.minPasswordLength === undefined ? "" : ` (min ${inputs.minPasswordLength} chars)`
            const password = inputs.authMethods.includes("password") ? ` Password${minimum}.` : ""
            return [
                `\`authMethods\`: ${methods}.${password}`,
                "",
                ...fence("bash", [
                    "T=$(spaceboy app signin --json | node -pe 'JSON.parse(fs.readFileSync(0)).accessToken')",
                    'curl -H "Authorization: Bearer $T" "$(spaceboy url /api/me)"',
                    "npm run e2e:web -- --page /runs --api /api/runs",
                ]),
                "",
                "- `auth.requireUser`, `auth.createTestUser`: `src/Services/Identity/Auth.ts`.",
            ]
        },
        body: (inputs, phones) => [
            section("caller", "Who is calling, in a REST endpoint", "auth.requireUser: the caller's id, team, guest flag"),
            "",
            ...fence("ts", [
                '// src/CloudFunctions/<name>.ts, made by `spaceboy add endpoint` (its errors handler answers 401/403)',
                'import { auth } from "../Services/Identity/Auth.js"',
                "",
                'routes.get("/api/runs", (req, res, next) => {',
                "    void (async () => {",
                "        const me = await auth.requireUser(req) // { userId, email, accountId, isGuest, authSubject }; 401 if none",
                "        res.json(await runsFor(me.userId))",
                "    })().catch(next)",
                "})",
            ]),
            "",
            "- `auth.requireUser(req, { guests: false })`: guests get 403. `auth.optionalUser(req)`: the caller or `undefined`.",
            "- Services take an `Actor`: `{ userId: me.userId, isOperator: false }`. `accountId` is the team.",
            "- Links in mail: `siteUrl(\"/runs/1\")` (same file) is `https://<site>/runs/1`.",
            "- Auth is source in your repo; its door is `src/Services/Identity/Auth.ts`. Read that file, never the engine behind it.",
            section("test-users", "Test users", "auth.createTestUser: token, password, sign-in link"),
            "",
            ...fence("ts", [
                "// development only; safe to call again: the same test user, a fresh token and link",
                'const rider = await auth.createTestUser({ email: "rider@example.com" })',
                "// → { userId, email, password, token, refreshToken, signInUrl }",
            ]),
            "",
            "- `token` is a Bearer session; `signInUrl` opens the web app signed in (single use, 10 minutes); " +
                "`password` (null when the password method is off) signs in on web and phones.",
            "- Another link for an existing test address: `auth.createSignInLink({ email, redirectTo?, ttlSeconds? })`.",
            "- Test addresses are `name@example.com` and `name@anything.test`; another address that has an account is `ALREADY_EXISTS`.",
            "- Terminal: `spaceboy app signin --json` prints `accessToken` for the default test person (`--persona <name>`, `spaceboy.verify.json`).",
            ...(inputs.authMethods.includes("email-code")
                ? ["- A link from the terminal: `spaceboy app signin --email rider@example.com --link`. Never build links or tokens by hand."]
                : []),
            "- Codes for test addresses: `spaceboy mail test-inbox --email <address>`.",
            "- Never read sign-in codes from the database or sign in as a real person.",
            section("web", "The web session", "useSession, authenticatedFetch, /login, your own form"),
            "",
            ...fence("tsx", [
                'import { useSession } from "../../Config/useSession" // web/app/src/Config/useSession.ts',
                'import { authenticatedFetch } from "../../Config/authenticatedFetch"',
                'import { runtime } from "../../Config/Runtime"',
                "",
                "const session = useSession() // { status: \"loading\" | \"signedIn\" | \"signedOut\", signOut }",
                'const runs = await (await authenticatedFetch("/api/runs")).json() // token attached, one 401 recovery',
                "",
                "// your own form, when /login will not do; success turns useSession to \"signedIn\"",
                "await runtime.authClient.signInWithPassword(email, password) // signUpWithPassword(email, password) the same",
                "await runtime.authClient.signInWithMagicLink(email) // emails a sign-in code; then verifyEmailOtp(email, code)",
                "await runtime.authClient.signInAnonymously()",
            ]),
            "",
            "- The starter's `/login` and `/signup` are done: link to `/login?returnTo=/runs` to come back; their words: `auth.copy` in `repobot.project.json`.",
            "- A failure throws `AuthRequestError` (`@base/core`): show its `message`. Where sign-up needs confirmation (production) it resolves " +
                "with no session: say \"check your email\". Never store or read the token yourself.",
            "- Signed-in pages: `npm run add -- page <name> --path /x --signed-in`; signed-out visitors sign in, then come back.",
            "- A `signInUrl` (test users) signs the browser in on load, then lands on `redirectTo` or the home page.",
            ...(phones.length > 0
                ? [
                      section("phones", "Sign-in on phones", "SignInView, components.auth, the phone session"),
                      "",
                      "- `SignInView` is the starter's sign-in screen, every method in `authMethods`; signed out, the root view shows it, " +
                          "and the shell once a session exists. Restyle it in place.",
                      "- To change the screen, edit `SignInView`; it calls `components.auth` (a global, like `store`), which signs in, stores the session " +
                          "and switches the root view.",
                      ...(phones.includes("IOS")
                          ? fence("swift", [
                                "await components.auth.signInWithPassword(email: email, password: password) // signUpWithPassword: same arguments",
                                "if await components.auth.sendEmailCode(email: email) { /* ask for the code */ }",
                                "await components.auth.verifyEmailCode(email: email, code: code)",
                                "// failed: store.sessionStore.state.lastError holds the text to show",
                            ])
                          : []),
                      ...(phones.includes("ANDROID")
                          ? fence("kotlin", [
                                "components.auth.signInWithPassword(email, password) // also signUpWithPassword, sendEmailCode, verifyEmailCode",
                                "// failed: store.sessionStore.state.value.lastError",
                            ])
                          : []),
                      "- Call your API with `api.get/post` (`spaceboy api routing call`): it attaches the token and refreshes it on a 401. " +
                          "Never read the token or call `/auth` yourself.",
                  ]
                : []),
            section("methods", "Sign-in methods and the /auth API", "methods, the /auth routes, sign-up on development"),
            "",
            `- Methods: ${inputs.authMethods.map((method) => `\`${method}\``).join(", ") || "none"} (\`authMethods\` in \`repobot.deploy.json\`).` +
                (inputs.authMethods.includes("password") && inputs.minPasswordLength !== undefined
                    ? ` Password (min ${inputs.minPasswordLength} chars).`
                    : ""),
            "- First of `password`/`email-code` is the sign-in form on web and phones; edit only this list.",
            "- The starter's clients call the site's `/auth/*` (the auth service, already deployed), never `/api`; never write `/api/auth` routes. " +
                "JSON in; a session is `{access_token, refresh_token, expires_in}`.",
            "",
            ...fence("bash", [
                'curl -s -X POST "$(spaceboy url /auth/signup)" -H "content-type: application/json" -d \'{"email":"ann@example.com","password":"long-enough-1"}\'',
                '# development: {"requires_confirmation":false,"access_token":...}: confirmed and signed in, no email',
                '# production: {"requires_confirmation":true}; the emailed link (/auth/confirm) signs them in',
            ]),
            "",
            '- `POST /auth/token`: `{grant_type: "password", email, password}`, or `{grant_type: "refresh_token", refresh_token}` (single use).',
            '- `POST /auth/otp {email}` emails a code; `POST /auth/verify {email, code, type: "email"}` → session. `POST /auth/anonymous` → a guest.',
            "- `POST /auth/signout {refresh_token}`; `GET /auth/config` → `{methods}`.",
            "- Codes on development: a test address's are in `spaceboy mail test-inbox`; until published, real addresses get them only in your organisation.",
            "- GitHub/Google use Spaceboy's shared dev client; consent clicks aren't blockers.",
        ],
    },
    {
        name: "data",
        title: "Tables, rows and migrations",
        about: "tables, row ids, inserts and queries",
        when: () => true,
        summary: () => [
            "`runsDb.insert(runsTable).values({ id: newRowIdForTable(runsTable), ... })` in `src/Services/Runs/`.",
        ],
        body: () => [
            section("rows", "Read and write rows (drizzle)", "insert and query rows; ids and timestamps"),
            "",
            ...fence("ts", [
                '// src/Services/Runs/RunsService.ts: services own the database; endpoints and resolvers call services',
                'import { desc, eq } from "drizzle-orm"',
                'import { newRowIdForTable } from "../../Data/BaseTable.js"',
                'import { runsTable, type Run } from "../../Data/Runs/Run.js"',
                'import { runsDb } from "../../Data/RunsDatabase.js"',
                "",
                "export async function addRun(userId: string, title: string, km: number): Promise<Run> {",
                "    const [row] = await runsDb",
                "        .insert(runsTable)",
                "        .values({ id: newRowIdForTable(runsTable), userId, title, km })",
                "        .returning()",
                "    return row!",
                "}",
                "",
                "export const runsFor = (userId: string) =>",
                "    runsDb.select().from(runsTable).where(eq(runsTable.userId, userId)).orderBy(desc(runsTable.rowCreatedAt))",
            ]),
            "",
            "- Every table gets `id` (text, `<prefix>_<uuid>`, made by `newRowIdForTable`, never a database default), `rowCreatedAt`, `rowUpdatedAt`.",
            "- Column types: `text`, `integer`, `bigint`, `boolean`, `numeric`, `double`, `date`, `timestamptz`, `jsonb`; `?` is nullable, `=v` a default.",
            "- Check ownership in the service (`where userId = actor.userId`); deny by default.",
            section("migrations", "Change a table", "migrations, applying them, querying a deployed database"),
            "",
            "- Change a table: `spaceboy add migration <what>`, write SQL, edit the `.ts` mirror (CI compares).",
            "- Schema change: push 1 adds, writes both, backfills (UPDATE … LIMIT); push 2 reads new, drops old.",
            "- Never edit an applied migration. `push` refuses unsafe SQL; its `next` says the safe way.",
            "- `npm run migrate` applies migrations locally; deploys apply them. `spaceboy db query \"select ...\"` reads a deployed database.",
            section("graphql", "A GraphQL domain", "types, resolvers and codegen: the files to add and edit"),
            "",
            "REST (`spaceboy add endpoint`) is the default. For GraphQL, start from the table and service above, then:",
            "",
            "- Schema: `Graphql/Core/Runs/Runs.gql` (new); the root fields go in `type Query` and `type Mutation` in `Graphql/Core/Schema.gql`.",
            "- Resolvers: `src/Graphql/Resolvers/Runs/RunsResolvers.ts` exports `runsResolvers` and `runsAuthorization`, " +
                "both listed in `src/Graphql/GraphqlResolvers.ts`. Resolvers call the service, never the database.",
            "- Every root field needs a rule in `runsAuthorization` (`ownData()`, `accountData()`, `publicField(why)`, `operatorOnly()`): an undeclared field is closed.",
            "- Resolvers return rows: add a `mappers` entry in `firebase/functions/graphql-codegen.yaml` and `PartiallyResolvedRun` " +
                "in `src/Graphql/Resolvers/PartiallyResolved.ts`, or the backend does not compile.",
            "- Clients: operations in `web/app/src/Graphql/Operations/Gql/Runs.ts`; `npm run codegen` writes the types and hooks. " +
                "Phones: `npm run graphql:ios:prebuild`, `npm run graphql:android:prebuild`.",
            "- Test through GraphQL in `firebase/functions/test/Runs/`; `npm test`.",
        ],
    },
    {
        name: "routing",
        title: "Endpoints, pages and screens",
        about: "REST endpoints, pages and screens",
        when: () => true,
        summary: () => [
            "`add endpoint`: Express in `src/CloudFunctions/`; `add page`: a web page in `Router.ts`.",
        ],
        body: (_inputs, phones) => [
            section("endpoint", "REST endpoint", "a route, its site path, webhooks"),
            "",
            ...fence("ts", [
                "// src/CloudFunctions/Runs.ts: add routes under the generated /health",
                'routes.post("/api/runs", express.json(), (req, res, next) => {',
                "    void (async () => {",
                "        const me = await auth.requireUser(req) // src/Services/Identity/Auth.ts; 401 without a session",
                "        const key = idempotencyKeyOf(req, me.userId) // src/Data/Utils/RowOperations.ts: the client's Idempotency-Key, or undefined",
                "        res.status(201).json(await addRun(me.userId, req.body.title, req.body.km, key))",
                "    })().catch(next) // Express 4: hand async failures to the error handler",
                "})",
            ]),
            "",
            "- `--path` adds it to `apiRoutes`: the site forwards every method, body, `Authorization` and cookies, so web and phones call one origin. " +
                "Cookie requests that change data must come from the app's own origin; a Bearer token works from anywhere.",
            "- Without `--path` it lives only at `<functionsBaseUrl>/<name>/...` (`spaceboy push --json` prints `endpoints.functionsBaseUrl`).",
            "- Errors: throw `RpcError` in services and map with `httpStatusFromRpcStatus`; the scaffold's handler does (`spaceboy api errors http`).",
            "- Webhooks: `express.raw({ type: \"*/*\" })` on that route; verify the signature over the raw bytes.",
            "",
            section("call", "Calling it from web and phones", "authenticatedFetch, api.get/post, idempotency keys"),
            "",
            ...fence("ts", [
                "// web: web/app/src/Config/authenticatedFetch.ts (token attached, one 401 recovery)",
                'const response = await authenticatedFetch("/api/runs", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body })',
            ]),
            ...(phones.includes("IOS")
                ? fence("swift", [
                      "// iPhone: ios/App/Api/ApiClient.swift",
                      'let run: Run = try await api.post("/api/runs", body: NewRun(title: t, km: 5), idempotencyKey: tapKey)',
                      "} catch { banner = ApiError.message(for: error) } // nil if cancelled",
                  ])
                : []),
            ...(phones.includes("ANDROID")
                ? fence("kotlin", [
                      "// Android: android/.../api/ApiClient.kt",
                      'val run: Run = api.post("/api/runs", NewRun(title = t, km = 5), idempotencyKey = tapKey)',
                      "} catch (e: Exception) { banner = ApiException.messageFor(e) } // null if cancelled",
                  ])
                : []),
            "",
            "- Idempotency key: one per user intent (a UUID made when the form opens), reused when the person taps again. " +
                "The route passes `idempotencyKeyOf(req, me.userId)` into `idempotentInsertAndGet` (`src/Data/Utils/RowOperations.ts`), " +
                "so a resend returns the first row. Payments and bookings always pass one.",
            ...(phones.length > 0
                ? [
                      "- Phones: `api.get/post/put/patch/delete` with a relative path (`signedIn: false` for public routes); it waits out a slow " +
                          "first connection, retries what is safe, and refreshes the token once on a 401. Sign in with `BuiltinAuthClient` " +
                          "(the starter's `SignInView`), never through `/api`. Show errors as above (a cancel is not \"offline\"). " +
                          "`npm run check` fails on hand-rolled phone HTTP or error text.",
                  ]
                : []),
            "",
            section("pages", "Web pages", "add page, the route registry, links, navigation"),
            "",
            ...fence("sh", ["npm run add -- page orders --path /orders --signed-in   # View/Orders/OrdersPage.tsx and its entry"]),
            ...fence("ts", [
                "// web/app/src/Config/Router.ts: the one list of pages; App.tsx renders every entry",
                'orders: { path: "/orders", page: lazy(() => import("../View/Orders/OrdersPage")), signedIn: true },',
            ]),
            "",
            "- `signedIn: true` pages render in the signed-in shell; signed-out visitors go to `/login` and come back.",
            "- Link with `<Link to={routes.orders.path}>`; a param path (`--path /orders/:id`) reads `useParams()`.",
            "- Never edit `web/app/src/App.tsx`: it is kernel-owned. Signed-in navigation: `web/app/src/View/Navbar/shellNavSections.tsx`.",
            ...(phones.length > 0
                ? [
                      "",
                      section("screens", "Phone screens", "add screen, the AppNav screen registry"),
                      "",
                      ...fence("sh", ["npm run add -- screen runs --title \"Runs\" --icon figure.run   # a view on each phone and its AppNav entry"]),
                      ...(phones.includes("IOS")
                          ? fence("swift", [
                                "// ios/App/AppNav.swift: the one list of signed-in screens, in sidebar order",
                                'AppScreen(id: "/runs", title: "Runs", systemImage: "figure.run") { RunsView() },',
                            ])
                          : []),
                      ...(phones.includes("ANDROID")
                          ? fence("kotlin", [
                                "// android/app/src/main/kotlin/com/baseapp/android/AppNav.kt",
                                'AppScreen(id = "/runs", title = "Runs", icon = Icons.Filled.Star) { RunsView() },',
                            ])
                          : []),
                      "",
                      "- The kernel's shell renders every entry, then account settings; the first opens after sign-in. Reorder or drop entries freely.",
                      "- `--icon` is an SF Symbol; Android takes the nearest Material core icon (Star if none).",
                      "- Never edit `KernelShellView`, `IOSApp.swift` or `MainActivity`: they are the starter's. Signed out, `SignInView` shows.",
                  ]
                : []),
        ],
    },
    {
        name: "errors",
        title: "Errors and HTTP statuses",
        about: "RpcError and its HTTP status",
        when: () => true,
        summary: () => [
            '`throw new RpcError("NOT_FOUND", "No such run.")`, never `Error`; HTTP: `httpStatusFromRpcStatus`.',
        ],
        body: () => [
            section("statuses", "Statuses", "RpcError statuses and their HTTP codes"),
            "",
            "| Status | HTTP | Use for |",
            "| --- | --- | --- |",
            "| `INVALID_ARGUMENT` | 400 | bad input; say which field |",
            "| `UNAUTHENTICATED` | 401 | no or expired session |",
            "| `PERMISSION_DENIED` | 403 | signed in, not allowed |",
            "| `NOT_FOUND` | 404 | missing, or not yours (do not reveal which) |",
            "| `ALREADY_EXISTS`, `FAILED_PRECONDITION`, `RESOURCE_EXHAUSTED`, `ABORTED`, `OUT_OF_RANGE` | 409 | conflicts, limits, wrong state |",
            "| `UNAVAILABLE` | 503 | retryable outage |",
            "| `INTERNAL` and the rest | 500 | bugs |",
            "",
            section("http", "In a REST endpoint", "the error handler; checkArgument"),
            "",
            ...fence("ts", [
                'import { httpStatusFromRpcStatus, RpcError } from "../Utils/RpcError.js"',
                "",
                "routes.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {",
                "    if (error instanceof RpcError) {",
                "        return res.status(httpStatusFromRpcStatus(error.status)).json({ error: error.message, code: error.status })",
                "    }",
                '    console.error(error) // shows in `spaceboy logs`',
                '    res.status(500).json({ error: "Something went wrong." })',
                "})",
            ]),
            "",
            "- Register it after the routes. Express 4 does not catch a rejected `async` handler: end each with `.catch(next)`.",
            "- GraphQL: a thrown `RpcError` answers HTTP 200 with `errors[0].extensions.code` set to the status.",
            "- `checkArgument(condition, message)` throws `INVALID_ARGUMENT`; `check(condition)` throws `INTERNAL`.",
            "- Messages reach the caller: never put SQL, tokens or other people's data in them.",
        ],
    },
    {
        name: "mail",
        title: "Email",
        about: "sending your app's own email",
        when: (_inputs, has) => has.has("EMAIL"),
        summary: () => [
            "`mailService.sendTemplatedMail({ toEmail, templateKey, ... })`; templates: `AppMailTemplates.ts`.",
        ],
        body: () => [
            section("templates", "Add a template and send it", "AppMailTemplates, sendTemplatedMailResult"),
            "",
            ...fence("ts", [
                "// src/Services/Mail/AppMailTemplates.ts (yours; the kernel never overwrites it)",
                "export const appMailTemplates = {",
                "    runLogged: {",
                '        subject: "{{title}} logged",',
                "        content: {",
                '            headline: "Nice run",',
                '            paragraphs: ["You ran **{{km}} km**."],',
                '            button: { label: "Open Rec Club", url: "{{url}}" },',
                '            reason: "You received this because you logged a run.",',
                "        },",
                "    },",
                "} satisfies Record<string, MailTemplate | HtmlMailTemplate>",
                'export const appMailSamples = { runLogged: { title: "Morning loop", km: "5", url: "https://example.com" } }',
                "",
                "// in a service, after the write commits",
                'import { mailService } from "../Mail/MailService.js"',
                "const result = await mailService.sendTemplatedMailResult({",
                '    toEmail, templateKey: "runLogged", variables: { title, km: String(km), url },',
                "    idempotencyKey: `run:${run.id}:logged`,",
                "})",
                '// result.outcome: "sent" | "held" | "not_sent" | "unconfirmed"; result.reason says why',
            ]),
            "",
            section("delivery", "Delivery, limits and production", "results, the development cap, mail domains"),
            "",
            "- `sendTemplatedMail` returns `true` when sent; mail never throws for delivery problems, so check the result.",
            "- Variables are strings; `**bold**` works in paragraphs. Every template needs a sample, or it does not compile.",
            "- Development: mail reaches real people from the test sender with no setup, under a daily cap for people outside your organisation " +
                "(one recipient, no attachments). `spaceboy mail status` shows the cap; `spaceboy mail log --limit 5` each send. Not a human step.",
            "- Production needs a mail domain: `spaceboy mail domains add <domain>`.",
            "- Test addresses (`name@example.com`, `name@x.test`) never receive your app's mail: `spaceboy mail log` shows it `failed`. " +
                "To see a message arrive on development, send it to your own address (`spaceboy whoami` prints it).",
            "- Sign-in codes are separate (`spaceboy api auth test-users`); there is no inbox for your app's own mail.",
        ],
    },
    {
        name: "files",
        title: "Files: upload, store, serve",
        about: "storing and serving files",
        when: (_inputs, has) => has.has("STORAGE"),
        summary: () => [
            "server `storageService.writeFile(...)`; clients `createUpload` → PUT → `finalizeUpload`.",
        ],
        body: (_inputs, phones) => [
            section("server", "Bytes the server holds", "storageService: write, read, check, delete"),
            "",
            ...fence("ts", [
                'import { storageService } from "../Services/Storage/StorageService.js"',
                "",
                "const upload = await storageService.writeFile({",
                "    idempotencyKey: `run:${runId}:map`,",
                "    userId: me.userId,               // the owner",
                '    contentType: "image/png",',
                '    bytesBase64: png.toString("base64"),',
                '    visibility: "PRIVATE",             // or "PUBLIC"',
                '    fileName: "map.png",',
                "})",
                "",
                "// an uploadId a client sent you (`spaceboy api files uploads`): check it before storing it",
                "const sent = await storageService.getUpload(uploadId) // NOT_FOUND if there is none",
                'if (sent.userId !== me.userId || sent.status !== "READY") throw new RpcError("NOT_FOUND", "No such upload.")',
            ]),
            "",
            "- Store `upload.id` on your row and return it in your API; clients make the URL (`spaceboy api files serve`). " +
                "The server has no storage address: never build one from environment variables.",
            "- Large or streamed bytes (video, a render on /tmp): `writeFileStream({ ..., source: path or stream, profile: \"MEDIA\" })`; " +
                "read with `readFileBytes` / `readFileStream({ userId, uploadId })`.",
            "- Delete: `storageService.deleteUpload({ userId, uploadId })`. Owner checks are in the service.",
            "",
            section("uploads", "Uploads from web and phones", "createUpload, PUT, finalizeUpload, then your endpoint"),
            "",
            ...fence("ts", [
                "// web, as AvatarCard in web/app/src/View/Settings/SettingsPage.tsx",
                'import { deriveStorageEndpoint, putUploadBytes } from "@base/core"',
                'import { useCreateUploadMutation, useFinalizeUploadMutation } from "../../generated/graphql/types"',
                "const [createUpload] = useCreateUploadMutation(), [finalizeUpload] = useFinalizeUploadMutation()",
                "const storage = deriveStorageEndpoint(import.meta.env.VITE_GRAPHQL_URL)",
                "const fields = { contentType: file.type, sizeBytes: file.size, visibility: \"PUBLIC\" }",
                "const slot = (await createUpload({ variables: { input: { idempotencyKey: crypto.randomUUID(), fields } } })).data!.createUpload",
                "await putUploadBytes({ endpoint: storage, uploadUrl: slot.uploadUrl, headersJson: slot.headersJson, body: file })",
                "await finalizeUpload({ variables: { input: { uploadId: slot.uploadId } } })",
                "// then POST { uploadId: slot.uploadId } to your endpoint",
            ]),
            "",
            ...(phones.length > 0
                ? [
                      "- Phones: the same three calls, `gql.createUpload`, `StorageUploadClient().putUploadBytes`, `gql.finalizeUpload`; " +
                          "copy `GraphQLAvatarApi` in " +
                          [
                              ...(phones.includes("IOS") ? ["`ios/App/Components/Storage/AvatarApi.swift`"] : []),
                              ...(phones.includes("ANDROID") ? ["`android/.../components/storage/AvatarApi.kt`"] : []),
                          ].join(" or ") +
                          ".",
                  ]
                : []),
            "- Types and cap: `src/Services/Storage/StorageConfig.ts` (DEFAULT: png, jpeg, webp, gif, svg, pdf, txt, csv, xlsx; 20 MB). " +
                "HEIC is refused (`INVALID_ARGUMENT`): send phone photos as JPEG.",
            "- Locally bytes live in `.devdata/storage`; deployed, in the environment's bucket. No keys to manage.",
            "",
            section("serve", "Showing a stored file", "the file URL on web and phones, PUBLIC and PRIVATE"),
            "",
            ...fence("tsx", [
                'import { buildPublicFileUrl, deriveStorageEndpoint } from "@base/core"',
                "const storage = deriveStorageEndpoint(import.meta.env.VITE_GRAPHQL_URL)",
                "<img src={buildPublicFileUrl(storage, run.mapUploadId)} />",
            ]),
            ...(phones.includes("IOS")
                ? fence("swift", [
                      "let storage = StorageUploadClient.endpoint(graphqlURL: appConfig.graphqlURL)!",
                      "AsyncImage(url: StorageUploadClient.publicFileURL(endpoint: storage, uploadId: run.mapUploadId))",
                  ])
                : []),
            ...(phones.includes("ANDROID")
                ? fence("kotlin", [
                      "val storage = StorageUploadClient.endpoint(appConfig.graphqlUrl)!!",
                      "val url = StorageUploadClient.publicFileUrl(storage, run.mapUploadId)",
                  ])
                : []),
            "",
            "- A PUBLIC file's URL is `<storage function>/file/<id>`, the same forever; anyone holding it can read it. " +
                "Deployed, it redirects to a short-lived bucket URL; `<img>` and image loaders follow.",
            "- PRIVATE: GraphQL `fileUrl(uploadId) { url }` (owner only), then `resolveStorageUrl(storage, url)`; valid 10 minutes. " +
                "Server: `storageService.resolveFileUrl({ userId, uploadId })` gives the same storage-relative `url`.",
            "- Terminal: `spaceboy url storage` is the storage function's address.",
        ],
    },
    {
        name: "live",
        title: "Live updates",
        about: "live.query over GET routes (never poll), a live map with moving markers (LiveMap, web/iPhone/Android)",
        when: (_inputs, has) => has.has("LIVE"),
        summary: () => ['`live.query(path, { on })`, never poll; a moving map: `spaceboy api live map` (LiveMap)'],
        body: (_inputs, phones) => [
            section("tables", "Tables: `live.query` (the default)", "add table --live, live.query on web and phones"),
            "",
            ...fence("bash", [
                'node scripts/scaffold/add.mjs table rides --columns "status:text, lat:double, lng:double" --live',
                "# writes SELECT kernel_live_enable('rides') and rides: liveTopic.table(ridesTable) in LiveTopics.ts",
            ]),
            "",
            ...fence("ts", [
                'import { live } from "../Live/live" // web/app/src/Live/live.ts',
                'live.query<Ride>(`/api/rides/${id}`, { on: "rides", ids: [id] }).subscribe(setRide) // returns stop',
                'live.query<Ride[]>("/api/rides?status=requested", { on: "rides" }).subscribe(setOpen)',
            ]),
            ...(phones.includes("IOS")
                ? [
                      "",
                      ...fence("swift", [
                          'for try await ride in live.query(Ride.self, "/api/rides/\\(id)", on: "rides", ids: [id]) { self.ride = ride }',
                      ]),
                  ]
                : []),
            ...(phones.includes("ANDROID")
                ? ["", ...fence("kotlin", ['live.query<Ride>("/api/rides/$id", on = "rides", ids = listOf(id)).collect { ride = it }'])]
                : []),
            "",
            "- Every committed write to the table signals followers; the client refetches your GET, the only read and the only authorisation.",
            "- No publish calls. The GET must answer 2xx (and contain each id) to follow; a 403/404 later drops the follow.",
            "- `ids` follow rows (up to 20); without them the whole table (lists refetch at most 1/s). Writes from psql are not published.",
            "- Off (sandbox, no `LIVE`): it polls the same GETs every 5 s. `live.stats()` says `live` or `polling`; never add your own poll.",
            "- An existing table: `SELECT kernel_live_enable('deliveries');` in a new migration plus the `liveTopic.table` line.",
            "- Followed paths must lie under `/api/<table>`; other routes: `liveTopic.table(t, { paths: [\"/api/x\"] })`.",
            "",
            section("map", "Live map: a marker that moves", "LiveMap: named markers kept in view, test ids"),
            "",
            ...fence("tsx", [
                'import { LiveMap } from "../Live/LiveMap" // web/app/src/Live/LiveMap.tsx: Leaflet',
                '<LiveMap testId="map" markers={[ // delivery from live.query above',
                '    delivery && { name: "shop", ...delivery.shop, tone: "success" },',
                '    delivery && { name: "home", ...delivery.home, tone: "danger" },',
                '    delivery?.courier && { name: "courier", ...delivery.courier },',
                "]} />",
            ]),
            ...(phones.includes("IOS")
                ? [
                      "",
                      ...fence("swift", [
                          'LiveMap(markers: [shop, home, delivery?.courier.map { LiveMapMarker(name: "courier", latitude: $0.lat, longitude: $0.lng) }]) // MapKit',
                      ]),
                  ]
                : []),
            ...(phones.includes("ANDROID")
                ? [
                      "",
                      ...fence("kotlin", [
                          'LiveMap(listOf(shop, home, delivery?.courier?.let { LiveMapMarker("courier", it.lat, it.lng) })) // osmdroid',
                      ]),
                  ]
                : []),
            "",
            "- Default: every marker stays in view; the map fits once, then holds still until one nears an edge, so the courier moves on screen.",
            "- `follow` (keep one marker centred, the map moves under it) is for navigation screens only, never a customer watching a courier.",
            "- A marker's name is its test id, as is: web `data-testid`, iOS `accessibilityIdentifier`, Android `testTag` (resource id).",
            "- Feed it from `live.query`, never a timer. Tiles: `MAP_TILES`, read at run time (default OpenStreetMap).",
            "",
            section("topics", "Keyed topics: games, cursors, custom signals", "LiveTopics rules, publish, useLive"),
            "",
            ...fence("ts", [
                "// src/Services/Live/LiveTopics.ts (yours)",
                "export const liveTopics: LiveTopicRegistry = {",
                "    runs: liveTopic.ownData(),                                  // one user's signals",
                '    board: liveTopic.publicField("the public leaderboard"),     // everyone, guests too',
                "    club: liveTopic.memberOnly(\"clubService.requireMember\", async ({ resourceId, actor }) => {",
                "        await clubService.requireMember(resourceId, actor) // throws for non-members",
                "        return true",
                "    }),",
                "}",
                'await liveService.publish({ key: "club", resourceId: id }) // after commit; ownData: userId; app-wide: no id',
                'await liveService.publishData({ key: "board" }, snapshot)   // sends data (publicField, or memberOnly { data: true })',
                'useLive([{ key: "club", resourceId: id }], { onChanged: () => refetch() }) // web/app/src/Live/useLive.ts',
            ]),
            "",
            "Rules: `ownData()`, `accountData()` (the team), `memberOnly(note, check)`, `publicField(reason)`, `workspaceShared(reason)`, `stateless()`, `operatorOnly()`. " +
                "Never declare a person's data `publicField` or `workspaceShared`.",
            "",
            "- A game, cursors or presence: a live room (`spaceboy add room`, `spaceboy api live-game`). `publishData` and `useLive` are deprecated.",
        ],
    },
    {
        name: "live-game",
        title: "Real-time multiplayer: a live room",
        about: "a real-time game, cursors or presence",
        when: (_inputs, has) => has.has("LIVE"),
        summary: () => ["`spaceboy add room arena`: you write step(); we tick and push. Never poll"],
        body: (_inputs, phones) => [
            section("room", "One command, your hooks", "add room, admit, input, step, onEnd, REST beside the room"),
            "",
            ...fence("bash", [
                "spaceboy add room arena   # defaults: 10 Hz, 4 players, 180 s",
                'npm run add -- room arena --hz 10 --players 6 --seconds 180 --path "/api/matches/**"   # the same generator, with options; --channel: cursors, presence',
            ]),
            "",
            "It writes `src/Services/Rooms/<Name>Room.ts` (your hooks), registers it, adds the `rooms` export (one instance on every tier: " +
                "the matches live in its memory, under a lease), routes `/api/_rooms/**` and `--path` to it, and a test that checks the frame size.",
            "",
            ...fence("ts", [
                "admit: async ({ id, user }) => await matches.isPlayer(id, user.userId), // who may follow and play",
                "input: (raw) => clamp(raw),                 // validate; undefined drops it",
                "step: (state, tick) => {                    // pure: move tick.players, tick.emit({...}), tick.addBot(key), tick.end()",
                "    for (const p of tick.players) if (p.input) p.x += p.input.dx * SPEED * tick.dt",
                "},",
                "onEnd: async (state, reason) => { if (state) await matches.save(state) }, // once; null when lost",
            ]),
            "",
            "- Declare what clients see in `fields` (`player` every tick, `meta` names and scores round-robin, `event` emitted). Never a whole state object.",
            "- Your routes under `path` run beside the room: `room.get(arenaRoom, id)` reads it, `room.send(arenaRoom, id, userId, input)` plays as that user.",
            "- Inputs answer 204 (never a snapshot). A restart ends a match (`onEnd(state, \"drained\")`, or `(null, \"lost\")`); save in `onEnd`.",
            "",
            section("clients", "Clients", "live.room on web, iPhone and Android"),
            "",
            ...fence("ts", [
                'const arena = live.room<ArenaPlayer>("arena", matchId)   // web/app/src/Live/live.ts',
                "useEffect(() => arena.subscribe(setSnapshot), [matchId])  // snapshot.players, .events, .you, .unacked, .status",
                "arena.send({ dx, dz, shoot })                             // latest only, at most 2 x hz a second",
            ]),
            ...(phones.includes("IOS")
                ? ["", ...fence("swift", ['for try await snapshot in live.room("arena", matchId).snapshots() { self.snapshot = snapshot }'])]
                : []),
            ...(phones.includes("ANDROID")
                ? ["", ...fence("kotlin", ['live.room("arena", matchId).snapshots.collect { snapshot = it }'])]
                : []),
            "",
            "Render from snapshots; move your own player at once and replay `unacked` over `you`. `status`: live, ending, ended, lost. " +
                "One stream carries rooms and `live.query` together; `live.stats()` says `live` or `polling`.",
            "",
            section("caps", "Caps", "how many rooms run at once, room_full"),
            "",
            "- Free development: four rooms of 4 players or three of 6 at 10 Hz (20 streams), then `429 room_full` with `retryAfterSeconds`; 4 room-hours a day.",
            "- The frame's size sets the room count: more fields, fewer rooms. The room's test fails when a frame can pass `snapshotBytes`.",
            "- `hz` above 10 fails at boot. The numbers: https://spaceboy.ai/docs/agents/limits.md#live-updates.",
        ],
    },
    {
        name: "jobs",
        title: "Scheduled and long-running jobs",
        about: "scheduled and long-running work",
        when: (_inputs, has) => has.has("JOBS"),
        summary: () => ["`spaceboy add job`, handlers safe to run twice; long work: `jobsService.start`; never `setInterval`."],
        body: () => [
            section("scheduled", "A scheduled job", "add job, cron, run now, run history"),
            "",
            ...fence("bash", [
                "spaceboy add job remind --every 1d --at 03:00 --domain Runs  # 5m..30m, 1h..12h (--at :MM), 1d, 7d; or --cron \"0 3 * * *\"",
                "spaceboy push && spaceboy jobs run remind --environment development  # ticks now, waits; a due time that already ran is not rerun",
                "spaceboy jobs runs remind  # status and errors of past runs",
            ]),
            "",
            "It writes `src/Services/Runs/RemindJob.ts` (your handler), its entry in `scheduledJobs` (`src/Jobs/JobsRegistry.ts`) and `JOBS` in `repobot.deploy.json`.",
            "",
            ...fence("ts", [
                "// src/Services/Runs/RemindJob.ts: call your domain's service; no timers anywhere",
                "export async function remindJob(): Promise<void> {",
                "    await runsService.sendDueReminders() // safe to run twice and to skip once",
                "}",
            ]),
            "",
            "- Cron is UTC, 5 fields: `*`, numbers, ranges, steps, lists. Names, `@hourly` and seconds are refused at boot.",
            "- Each due time runs at most once; a crash mid-run is not retried. Write deletes with cutoffs, upserts, recomputations.",
            "- A throw records the run `FAILED` (`spaceboy jobs runs <name>`) and never stops other jobs.",
            "- Deployed, one scheduler ticks every 5 minutes; locally a ticker runs every 60 s. Never `setInterval` for recurring work.",
            "",
            section("long", "Long work (renders, batches): continuable jobs", "jobsService.start, checkpoints, leases"),
            "",
            ...fence("ts", [
                "// src/Services/Jobs/ContinuableJobs.ts (yours)",
                "export const continuableJobs: ContinuableJob[] = [{",
                '    name: "render-reel",',
                '    description: "Renders a reel, a batch of frames per step.",',
                "    run: async ({ key, state, deadline, checkpoint }) => {",
                "        let { frame } = state as { frame: number }",
                "        while (frame < TOTAL && Date.now() < deadline.getTime()) {",
                "            frame = await reelService.renderBatch(key, frame)",
                "            await checkpoint({ frame }) // a crash resumes from here",
                "        }",
                "        return frame < TOTAL ? { continue: { checkpoint: { frame } } } : { done: true }",
                "    },",
                "}]",
                "",
                "// anywhere on the server; idempotent on the key: starting it again returns the same run",
                'await jobsService.start("render-reel", { key: `reel:${reelId}`, state: { frame: 0 } })',
            ]),
            "",
            "- Each step runs under a lease (up to 540 s); `{ continue: { checkpoint, afterSeconds? } }` runs the next step in a fresh invocation.",
            "- Make each step safe to redo from its checkpoint. `checkpoint()` throws `JobLeaseLostError` when another worker took over: stop.",
            "- Limits: `maxSteps` (100), `concurrency` (1), `leaseSeconds`. `spaceboy jobs runs <name> --key <key>`; `spaceboy logs --search <key>`.",
        ],
    },
    {
        name: "payments",
        title: "Payments: checkout, subscriptions, server charges",
        about: "checkout, subscriptions, charges",
        when: (_inputs, has) => has.has("PAYMENTS"),
        summary: () => ["prices in a server catalog; `paymentsService.createCheckoutSession`, never Stripe directly."],
        body: () => [
            section("checkout", "One-off checkout", "a server catalog, createCheckoutSession"),
            "",
            ...fence("ts", [
                "// src/Services/Runs/RaceEntryService.ts: your catalog, then the kernel; the client sends a productKey, never an amount",
                'import { paymentsService, type PaymentProduct } from "../Payments/index.js"',
                'import { RpcError } from "../../Utils/RpcError.js"',
                "",
                'const fees: PaymentProduct[] = [{ key: "entry", name: "Race entry", priceMinorUnits: 1500, currency: "usd" }]',
                "",
                "export async function entryCheckout(idempotencyKey: string, origin: string, productKey: string) {",
                "    const product = fees.find((fee) => fee.key === productKey)",
                '    if (!product) throw new RpcError("NOT_FOUND", "No such entry.")',
                '    return paymentsService.createCheckoutSession({ idempotencyKey, origin, product, returnPath: "/thanks" })',
                "} // → CheckoutSession: send the buyer to its checkoutUrl",
            ]),
            "",
            "- Optional: `buyerEmail`, `locale` (`\"fr\"`), `lineItems` that add up to the price, `successMessage` on the product.",
            "- After paying, `/checkout/success` verifies the session with Stripe server-side, then sends the buyer to `<returnPath>?session=<id>`; " +
                "your page re-reads `checkoutSession(id)`. Never trust the redirect alone. A new attempt needs a new idempotency key.",
            "- On Spaceboy no Stripe webhook reaches the app: build nothing that waits for one.",
            section("delivery", "After payment", "delivered files, purchases, the exemplar"),
            "",
            "- A file in `firebase/functions/delivery/<productKey>/` is served after payment (`deliveryAvailable`). Paid one-offs land in `purchases`.",
            "- Exemplar: `src/Services/Shop/` (catalog, service, `createCheckoutSession` mutation).",
            "",
            section("subscriptions", "Subscriptions", "subscription checkout, gating, the portal"),
            "",
            '- Product with `kind: "subscription"`, `interval: "month" | "year"`; ' +
                "`paymentsService.createSubscriptionCheckoutSession({ idempotencyKey, origin, product, userId })` from a signed-in mutation only.",
            "- Gate features with `await paymentsService.hasActiveSubscription(userId, productKey)`; only `ACTIVE` counts. Never read the table yourself.",
            "- `mySubscription(productKey)` and `createBillingPortalSession(origin)` (Stripe's portal) are done. Exemplar: `src/Services/Saas/`.",
            "",
            section("charges", "Charging later, no checkout page (a ride, metered use)", "chargeTestOrSaved"),
            "",
            ...fence("ts", [
                "const charge = await paymentsService.chargeTestOrSaved({",
                "    reference: `ride:${ride.id}`,      // one payment per reference: calling again charges nothing",
                "    amountMinorUnits: ride.fareCents,   // from your records, never the client",
                '    currency: "usd",',
                '    paymentMethod: "pm_card_visa",     // development test method; production: a saved method + customerId',
                "})",
                '// charge.outcome: "succeeded" | "pending" (poll retrieveCharge(charge.id)) | "declined" | "canceled"',
            ]),
            "",
            section("modes", "Modes", "test checkout, Stripe test cards, production"),
            "",
            "- No Stripe key: a labelled test checkout in the app (`/checkout/test`), no money. Real Stripe test cards on development: " +
                "`spaceboy integrations stripe connect --development`, then redeploy. Production needs the account's live Stripe key.",
        ],
    },
    {
        name: "push",
        title: "Push notifications",
        about: "notifications to a user's devices",
        when: (_inputs, has) => has.has("PUSH"),
        summary: () => ["`pushService.sendPush({ toAppUserId, templateKey, variables })`; templates: `PushTemplates.ts`."],
        body: () => [
            section("send", "Send a notification", "a template, sendPush, tests"),
            "",
            ...fence("ts", [
                "// src/Services/Push/PushTemplates.ts: add an entry to pushTemplates",
                'runReminder: { title: "{{name}} at {{time}}", body: "Your run starts soon." },',
                "",
                "// your service",
                'import { pushService } from "../Push/PushService.js"',
                'await pushService.sendPush({ toAppUserId: userId, templateKey: "runReminder", variables: { name: "Hill run", time: "7:00" } })',
            ]),
            "",
            "- Every device the user registered gets it. Best effort: `false` and a log line when no device or channel is set up; it never fails your flow.",
            "- Values are plain text; a missing `{{variable}}` throws `INTERNAL`. Never build notification text or call Web Push, APNs or FCM yourself.",
            "- Tests: `setPushWrapperForTests(new FakePushWrapper())`, then `lastNotificationTo(endpoint)`.",
            "- On a schedule: a job (`spaceboy api jobs scheduled`) that calls `sendPush`.",
            section("devices", "Device registration", "web permission, phone tokens, delivery"),
            "",
            "- Web: the Settings page's Notifications card asks permission (only when the person turns it on) and calls `registerPushDevice`. " +
                "Deploys deliver web push with platform keys.",
            "- Phones post their APNs or FCM token through the same `registerPushDevice(platform, endpoint, subscriptionJson)`; " +
                "`unregisterPushDevice(endpoint)` removes one. iPhone delivery needs the Apple push key, Android `FCM_SERVICE_ACCOUNT`.",
            "- Re-registering is safe: the row is keyed on the endpoint and moves to whoever is signed in.",
        ],
    },
    {
        name: "ai",
        title: "AI chat and model calls",
        about: "the chat surface and your own tools",
        when: (_inputs, has) => has.has("AI"),
        summary: () => ["`useAiChat()` + `AiChatThread` (web); the model's tools: `src/Services/Ai/AiChatTools.ts`."],
        body: () => [
            section("chat", "A chat page", "useAiChat and AiChatThread; modes and keys"),
            "",
            ...fence("tsx", [
                'import { AiChatThread } from "@ui"',
                'import { useAiChat } from "../../Ai/useAiChat" // web/app/src/Ai/useAiChat.ts',
                "",
                "const chat = useAiChat()",
                "<AiChatThread responses={chat.responses} streaming={chat.streaming} errorMessage={chat.errorMessage}",
                "    onSubmit={chat.submit} onStop={chat.stop} />",
            ]),
            "",
            "- iPhone: `AiChatStore` + `AiChatComponent` behind your own view.",
            "- Locally a simulated assistant answers (no key, no cost). Deploys call the real model: the account's OpenAI key, " +
                "or keyless through the platform gateway, billed to credits. Never call OpenAI directly or put a key in the app.",
            "- The prompt and model: `AI_CHAT_SYSTEM_PROMPT`, `AI_CHAT_MODEL` in `src/Services/Ai/AiChatService.ts`. " +
                "History is the client's; save conversations in your own table.",
            section("tools", "Tools on your data", "give the model functions that call your services"),
            "",
            "- Add an entry to `aiChatTools` in `src/Services/Ai/AiChatTools.ts` (name, a description the model reads, JSON-schema `parameters`) " +
                "and a case in `executeAiChatTool` that calls your service.",
            "- Return a JSON string; return failures as a JSON error, never throw, so the model can recover. Tool calls show in the thread on every platform.",
            "- Pinned by `firebase/functions/test/Ai/AiTest.ts`.",
        ],
    },
    {
        name: "documents",
        title: "PDF documents",
        about: "PDFs from a template and data",
        when: (_inputs, has) => has.has("DOCUMENTS"),
        summary: () => ["templates in `firebase/functions/documents/templates/<key>/`; `documentGenerationService`."],
        body: () => [
            section("generate", "Generate a PDF", "a template's four files, generating on the server and on web"),
            "",
            "- A template is a folder `firebase/functions/documents/templates/<key>/`: `template.html` and `template.css` (Mustache), " +
                "`schema.json` (fields, `pageSize`), `sample.json`. Copy `invoice/` and reshape it.",
            "- Pass money and dates as formatted strings; optional fields as `{{#notes}}...{{/notes}}`. Overrides that miss the schema fail loudly.",
            "",
            ...fence("ts", [
                '// server: src/Services/Documents/DocumentGenerationService.ts',
                'const { fileName, pdf } = await documentGenerationService.generateDocument({ templateKey: "invoice", overrides })',
                "// generate and store it as a file: generateAndFileDocument({ templateKey, overrides, idempotencyKey, userId, visibility })",
            ]),
            "",
            "- Web: `generateAuthenticatedDocumentPdf(deriveDocumentsEndpoint(import.meta.env.VITE_GRAPHQL_URL), { templateKey, overrides })` " +
                "(`web/app/src/Config/documentsAuth.ts`) returns `{ fileName, blob }`. Generating needs a session, so declare `AUTH` too.",
            "- Locally the machine's Chromium renders; deploys use the platform's renderer.",
        ],
    },
    {
        name: "worker",
        title: "Background worker",
        about: "work every few seconds or as rows arrive",
        when: (_inputs, has) => has.has("WORKER"),
        summary: () => ["tickers, consumers: `Services/Worker/WorkerTasks.ts`; safe to run twice."],
        body: () => [
            section("tasks", "Tickers and consumers", "WorkerTasks, which tool, the production add-on"),
            "",
            ...fence("ts", [
                "// src/Services/Worker/WorkerTasks.ts (yours)",
                "export const workerTasks: WorkerTaskRegistry = {",
                '    tickers: [{ name: "market-tick", everySeconds: 1, run: async () => { await marketService.tick() } }],',
                "    // drain(): claim a batch with FOR UPDATE SKIP LOCKED, handle it, return how many; 0 waits idleSeconds",
                '    consumers: [{ name: "send-receipts", idleSeconds: 2, drain: async () => await receiptsService.sendBatch() }],',
                "}",
            ]),
            "",
            "- Which tool: every few minutes or less often, a job (`spaceboy api jobs`); a match or loop that ticks, a live room " +
                "(`spaceboy api live-game room`); telling pages, `spaceboy api live`.",
            "- One instance runs tasks; a run can repeat around a deploy, so every handler must be safe to run twice. A throw is logged and retried at the next run.",
            "- Production only, as a monthly add-on: `spaceboy environments worker production` shows the price and state. Locally the emulator runs it.",
        ],
    },
    {
        name: "app-config",
        title: "API base URL and app config",
        about: "the API base URL on web and phones",
        when: () => true,
        summary: () => ["call /api via `authenticatedFetch` (web) or `api.get/post` (phones); never hand-roll HTTP"],
        body: (inputs, phones) => [
            section("web", "Web", "relative /api paths, authUrl"),
            "",
            "Call `fetch(\"/api/runs\")` with a relative path: the site serves your `apiRoutes` on the page's own origin, in every environment. " +
                "This project's: " +
                (inputs.apiRoutes.length > 0
                    ? inputs.apiRoutes.map((route) => `\`${route.path}\` → \`${route.function}\``).join(", ")
                    : "none yet") +
                ". The absolute URL: `spaceboy url /api/x`.",
            "",
            "- Sign-in is on the same site: `https://<site>/auth/...` (`spaceboy api auth methods`). Never commit endpoint URLs.",
            ...(phones.length > 0
                ? [
                      "",
                      section("phones", "Phones", "where the phone apps get their address"),
                      "",
                      "`spaceboy push` (and `spaceboy app config` on demand) writes git-ignored config: " +
                          (phones.includes("IOS") ? "`ios/App/Config/Config.local.plist`" : "") +
                          (phones.length > 1 ? " and " : "") +
                          (phones.includes("ANDROID") ? "`android/app/src/developmentDebug/assets/config.local.properties`" : "") +
                          ", with `GRAPHQL_URL` and `WEB_ORIGIN`. Rebuild after it changes.",
                      "",
                      "- `api` (`spaceboy api routing call`) calls `/api/...` on `WEB_ORIGIN`; never build a URL from the origin yourself.",
                      "- The build fails with the command to run when the config is missing; run it, do not paste URLs into committed files " +
                          "(`npm run check` fails on a committed endpoint URL).",
                  ]
                : []),
            "",
            section("settings", "Settings and secrets", "process.env, add env, secrets"),
            "",
            "- Server code reads `process.env.NAME`. Declare it with `spaceboy add env NAME` (add `--secret` for a secret); " +
                "a secret's value comes from your person: `spaceboy secrets set NAME` reads it in their terminal.",
            "- Never put secrets in git, in `VITE_` variables or in phone config.",
        ],
    },
]

export const CARD_NAMES = CARDS.map((card) => card.name)

/** The renderer's view of which phones the project builds. */
export function phonesOf(inputs) {
    return ["IOS", "ANDROID"].filter((platform) => inputs.platforms.includes(platform))
}

function hasOf(inputs) {
    return new Set(inputs.capabilities.map((value) => value.toUpperCase()))
}

/** The cards that apply to this project, in order. The kernel checkout gets every card. */
export function cardsFor(inputs) {
    const has = hasOf(inputs)
    return CARDS.filter((card) => inputs.kernel || card.when(inputs, has))
}

/** AGENTS.md's whole sections for the core cards that apply (CORE_CARDS). */
export function renderCoreCards(inputs) {
    const phones = phonesOf(inputs)
    return cardsFor(inputs)
        .filter((card) => CORE_CARDS.includes(card.name))
        .map((card) => [`## ${card.title} (\`${card.name}\`)`, "", ...card.summary(inputs, phones)].join("\n"))
}

/**
 * AGENTS.md's one line for each other card that applies, at most
 * MAX_LINE_CHARS. A card with no summary is reached from another card
 * (live-game from live) and has no line.
 */
export function cardLines(inputs) {
    const phones = phonesOf(inputs)
    return cardsFor(inputs)
        .filter((card) => !CORE_CARDS.includes(card.name))
        .flatMap((card) => {
            const summary = card.summary(inputs, phones)
            if (summary.length > 1) throw new Error(`card ${card.name}: AGENTS.md takes one line, not ${summary.length}`)
            return summary.map((line) => `- \`${card.name}\`: ${line}`)
        })
}

function cardNamed(name, inputs) {
    const card = CARDS.find((candidate) => candidate.name === name)
    if (card === undefined) {
        throw new Error(unknownCardMessage(name, inputs))
    }
    return card
}

/**
 * What `spaceboy api <name>` says for a name that is no card: the nearest
 * real commands first, then every card. A card and its section in one
 * argument ("files server", a shell that did not split it) points at the
 * two-argument form.
 */
export function unknownCardMessage(name, inputs) {
    const nearest = nearestCards(name, inputs)
    const hint = nearest.length > 0 ? ` Did you mean ${nearest.map((command) => `\`${command}\``).join(", ")}?` : ""
    return `No card "${name}".${hint} Cards: ${CARD_NAMES.join(", ")}.`
}

/**
 * Up to three `spaceboy api ...` commands near a name that is no card, from
 * the first test that finds any: the card named by the first word (with its
 * section), a section's name ("uploads"), a near spelling ("file", "jbos"),
 * then a word in a card's titles ("storage", "email", "login").
 */
export function nearestCards(name, inputs) {
    const [first = "", second] = String(name).trim().toLowerCase().split(/\s+/)
    const sectionsOf = (card) => cardSections(card.name, inputs)
    const squash = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, "")
    const tests = [
        (card) => card.name === first && `${card.name}${sectionsOf(card).some((part) => part.name === second) ? ` ${second}` : ""}`,
        (card) => sectionsOf(card).some((part) => part.name === first) && `${card.name} ${first}`,
        (card) => first.length >= 3 && editDistance(first, card.name) <= (first.length <= 4 ? 1 : 2) && card.name,
        (card) =>
            first.length >= 4 &&
            squash([card.title, card.about, ...sectionsOf(card).flatMap((part) => [part.title, part.about])].join(" ")).includes(squash(first)) &&
            card.name,
    ]
    for (const test of tests) {
        const found = CARDS.map(test).filter(Boolean)
        if (found.length > 0) return found.slice(0, 3).map((command) => `spaceboy api ${command}`)
    }
    return []
}

function editDistance(a, b) {
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
    for (let i = 1; i <= a.length; i++) {
        const current = [i]
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
        }
        previous = current
    }
    return previous[b.length]
}

/**
 * A card's sections for this project: { name, title, about, lines }, in
 * order. A section with no lines for this project (phones only) is left out.
 */
export function cardSections(name, inputs) {
    const card = cardNamed(name, inputs)
    const sections = []
    for (const entry of card.body(inputs, phonesOf(inputs))) {
        if (typeof entry === "object" && entry !== null) {
            sections.push({ name: entry.section, title: entry.title, about: entry.about, lines: [] })
        } else if (sections.length === 0) {
            throw new Error(`card ${name}: its body must start with a section`)
        } else {
            sections.at(-1).lines.push(entry)
        }
    }
    return sections.map((part) => ({ ...part, lines: trimBlank(part.lines) })).filter((part) => part.lines.length > 0)
}

function trimBlank(lines) {
    let start = 0
    let end = lines.length
    while (start < end && lines[start] === "") start++
    while (end > start && lines[end - 1] === "") end--
    return lines.slice(start, end)
}

/** One whole card, as the website serves it: every section under its own heading. */
export function renderCard(name, inputs) {
    const card = cardNamed(name, inputs)
    const summary = card.summary(inputs, phonesOf(inputs)) // empty: a card AGENTS.md reaches through another card
    const parts = cardSections(name, inputs).flatMap((part) => [
        `## ${part.title} (\`spaceboy api ${card.name} ${part.name}\`)`,
        "",
        ...part.lines,
        "",
    ])
    return `${[`# ${card.title} (\`spaceboy api ${card.name}\`)`, "", ...(summary.length > 0 ? [...summary, ""] : []), ...parts].join("\n").trimEnd()}\n`
}

/** `spaceboy api <card>`: the card's section index, one line per section. */
export function renderCardSections(name, inputs) {
    const card = cardNamed(name, inputs)
    const lines = cardSections(name, inputs).map((part) => `- \`${part.name}\`: ${part.about}`)
    return `${[`# ${card.title}: \`spaceboy api ${card.name} <section>\``, "", ...lines].join("\n")}\n`
}

/** `spaceboy api <card> <section>`: one section; undefined when the card has no such section here. */
export function renderCardSection(name, sectionName, inputs) {
    const card = cardNamed(name, inputs)
    const part = cardSections(name, inputs).find((candidate) => candidate.name === sectionName)
    if (part === undefined) return undefined
    return `${[`# ${card.title}: ${part.title} (\`spaceboy api ${card.name} ${part.name}\`)`, "", ...part.lines].join("\n")}\n`
}

/** The list `spaceboy api` prints without a name. */
export function renderCardIndex(inputs) {
    const has = hasOf(inputs)
    const lines = CARDS.map(
        (card) =>
            `- \`${card.name}\`: ${card.about}` + (inputs.kernel || card.when(inputs, has) ? "" : " (not declared here)"),
    )
    return `${["# Cards: `spaceboy api <card>` lists its sections", "", ...lines].join("\n")}\n`
}
