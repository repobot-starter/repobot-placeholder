// `add endpoint <name>`: an HTTP Cloud Function. The handler module in
// src/CloudFunctions/, its lazy export in src/index.ts (the shape
// test/Deploy/LazyEntryTest.ts pins), and optionally a site route in
// repobot.deploy.json `apiRoutes` so the app's own domain serves it for
// every method, with the body, Authorization and cookies.

import { pascal, requireMatch } from "./names.mjs"
import { PATHS, readDeployManifest, renderTemplate, ScaffoldError, writeDeployManifest } from "./project.mjs"

/** Deployed names get a prefix of up to 32 characters, and Google caps function names at 62. */
const EXPORT_NAME_BUDGET = 30

function sitePath(path) {
    const ok =
        /^(\/[A-Za-z0-9._~-]+)+(\/\*{1,2})?$/.test(path) &&
        !/^\/(assets|auth)(\/|$)/.test(path) &&
        !/\.[A-Za-z0-9]+$/.test(path)
    if (!ok) {
        throw new ScaffoldError(
            `--path ${path} is not a site route. Expected literal segments, optionally ending in /* (one more ` +
                "segment) or /** (any depth), for example --path /api/** or --path /dashboard; not under /assets " +
                "or /auth, not the whole site, not a file name.",
            2,
        )
    }
    return path
}

export function addEndpoint(project, name, options) {
    const base = requireMatch(
        name,
        /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/,
        "Endpoint name",
        "lowercase snake_case, for example traffic or github_hooks",
    )
    const exportName = `${base}__request__api`
    if (exportName.length > EXPORT_NAME_BUDGET) {
        throw new ScaffoldError(
            `Endpoint name "${base}" is too long: the function ${exportName} has ${exportName.length} characters and ` +
                `the limit is ${EXPORT_NAME_BUDGET} (deploys prefix every name). Use at most ` +
                `${EXPORT_NAME_BUDGET - "__request__api".length} characters.`,
            2,
        )
    }
    const route = options.path === undefined ? undefined : sitePath(options.path)
    const moduleName = pascal(base)
    const moduleFile = `${PATHS.cloudFunctions}/${moduleName}.ts`
    const builder = `build${moduleName}ExpressApp`

    const index = project.readRequired(PATHS.functionsIndex, "the function cannot be exported")
    const exported = new RegExp(`^export const ${exportName}\\b`, "m").test(index)
    if (exported && !project.exists(moduleFile)) {
        throw new ScaffoldError(
            `${exportName} is exported from ${PATHS.functionsIndex} already, but not from ${moduleFile}; ` +
                "pick another name.",
        )
    }

    const prefix = route?.replace(/\/\*{1,2}$/, "")
    project.create(
        moduleFile,
        renderTemplate("endpoint.ts.template", {
            exportName,
            builder,
            siteNote:
                route === undefined
                    ? ""
                    : `\n *\n * The app's site serves it too, at https://<site>${prefix}/... (repobot.deploy.json\n` +
                      " * apiRoutes): every method, with the body, the Authorization header and\n" +
                      " * cookies, so the web app and native apps call one origin. A request that\n" +
                      " * changes something and carries cookies must come from the app's own origin\n" +
                      " * (the site answers 403 otherwise); a Bearer token works from anywhere.",
            mount:
                prefix === undefined || prefix === route
                    ? "\n    app.use(routes)\n"
                    : `\n    // The same routes under ${prefix} (the site route) and at the function's root.\n` +
                      `    app.use("${prefix}", routes)\n    app.use(routes)\n`,
        }),
    )

    if (!exported) {
        const block =
            `export const ${exportName} = lazyOnRequest({ cors: true }, () =>\n` +
            `    import("./CloudFunctions/${moduleName}.js").then((module) => module.${builder}()),\n` +
            `)\n`
        const statements = [...index.matchAll(/^export const \w+ = lazyOnRequest\(/gm)]
        if (statements.length === 0 || !/import \{[^}]*\blazyOnRequest\b[^}]*\}/.test(index)) {
            throw new ScaffoldError(
                `${PATHS.functionsIndex} has no lazyOnRequest exports to follow; add ${exportName} by hand ` +
                    "(see the comment at the top of that file).",
            )
        }
        const last = statements[statements.length - 1]
        const end = index.indexOf("\n)\n", last.index)
        if (end < 0) {
            throw new ScaffoldError(`Could not find the end of the last export in ${PATHS.functionsIndex}; add ${exportName} by hand.`)
        }
        const at = end + "\n)\n".length
        project.update(PATHS.functionsIndex, index.slice(0, at) + "\n" + block + index.slice(at))
    } else {
        project.unchanged(PATHS.functionsIndex)
    }

    if (route !== undefined) {
        const manifest = readDeployManifest(project)
        if (manifest === undefined) {
            project.note(`No ${PATHS.deployManifest} here, so the site route ${route} was not declared.`)
        } else {
            const routes = Array.isArray(manifest.apiRoutes) ? manifest.apiRoutes : []
            const documentRoutes = Array.isArray(manifest.documentRoutes) ? manifest.documentRoutes : []
            const taken = routes.find((entry) => entry.path === route)
            if (taken !== undefined && taken.function !== exportName) {
                throw new ScaffoldError(`Site route ${route} already goes to ${taken.function} (${PATHS.deployManifest}).`)
            }
            // A route made by an older `add endpoint` (a GET/HEAD document
            // route) moves to apiRoutes; one for another function stays put.
            const legacy = documentRoutes.find((entry) => entry.path === route)
            if (legacy !== undefined && legacy.function !== exportName) {
                throw new ScaffoldError(
                    `Site route ${route} is a document route for ${legacy.function} (${PATHS.deployManifest}); pick another path.`,
                )
            }
            if (taken === undefined || legacy !== undefined) {
                if (taken === undefined && routes.length >= 20) {
                    throw new ScaffoldError(`${PATHS.deployManifest} has 20 apiRoutes already, the most a site takes.`)
                }
                if (taken === undefined) {
                    manifest.apiRoutes = [...routes, { path: route, function: exportName }]
                }
                if (legacy !== undefined) {
                    const kept = documentRoutes.filter((entry) => entry !== legacy)
                    if (kept.length > 0) {
                        manifest.documentRoutes = kept
                    } else {
                        delete manifest.documentRoutes
                    }
                    project.note(`Moved ${route} from documentRoutes to apiRoutes: the site now forwards every method with credentials.`)
                }
                writeDeployManifest(project, manifest)
            } else {
                project.unchanged(PATHS.deployManifest)
            }
        }
    }

    return {
        summary: { function: exportName, module: moduleFile, builder, sitePath: route ?? null },
        next: [
            "npm run check",
            "spaceboy push",
            `curl "<functionsBaseUrl from spaceboy push>${exportName}/health"` +
                (route === undefined ? "" : `   (or https://<site>${prefix}/health)`),
        ],
        usage:
            `Add routes to ${moduleFile} (routes.get / routes.post / ...). A /health route answering {"ok": true} is there to start.` +
            " The caller: `const me = await auth.requireUser(request)` (src/Services/Identity/Auth.ts; /me shows it)." +
            (route === undefined
                ? ""
                : ` Call it from web with authenticatedFetch("${prefix}/...") (web/app/src/Config/authenticatedFetch.ts)` +
                  ` and from phones with api.get/post("${prefix}/...") (ios/App/Api, android/.../api): both attach the` +
                  " session token. For a POST that must not run twice, the client passes an idempotency key and the" +
                  " route reads it with idempotencyKeyOf (spaceboy api routing)." +
                  ` Live: a GET route over a --live table is followed with live.query("${prefix}/...", { on, ids })` +
                  ` (web), live.query(T.self, "${prefix}/...", on:, ids:) (iOS), live.query<T>("${prefix}/...", on =, ids =)` +
                  " (Android); it refetches on change, so never poll it."),
    }
}
