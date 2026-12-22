// `add screen <name> [--title "Runs"] [--icon house]`: a phone screen on each
// phone app the project has, and its entry in that app's screen registry
// (ios/App/AppNav.swift, android/.../AppNav.kt), which the kernel's signed-in
// shell renders. A project whose app predates the registry gets the view and
// the lines to add to its KernelShellView by hand. New Swift files need no
// Xcode project edit: ios/App is a synchronized folder of the app target.

import { readdirSync } from "node:fs"
import { pascal, requireMatch } from "./names.mjs"
import { escapeRegExp, ScaffoldError } from "./project.mjs"

const IOS_APP = "ios/App"
const IOS_NAV = `${IOS_APP}/AppNav.swift`
const IOS_SHELL = `${IOS_APP}/View/Navigation/KernelShellView.swift`
const ANDROID_PACKAGE = "com.baseapp.android"
const ANDROID_ROOT = `android/app/src/main/kotlin/${ANDROID_PACKAGE.replaceAll(".", "/")}`
const ANDROID_NAV = `${ANDROID_ROOT}/AppNav.kt`
const ANDROID_SHELL = `${ANDROID_ROOT}/view/navigation/KernelShellView.kt`
const SETTINGS_ID = "/settings"
const DEFAULT_ICON = "star"

/**
 * SF Symbol (the --icon value) to the nearest icon in Material's core set,
 * which every Android starter has; anything else is Star.
 */
const MATERIAL_ICONS = {
    house: "Home",
    person: "Person",
    "person.circle": "AccountCircle",
    "person.crop.circle": "AccountCircle",
    star: "Star",
    heart: "Favorite",
    calendar: "DateRange",
    mappin: "Place",
    "mappin.and.ellipse": "Place",
    location: "LocationOn",
    map: "Place",
    cart: "ShoppingCart",
    bag: "ShoppingCart",
    magnifyingglass: "Search",
    envelope: "Email",
    phone: "Phone",
    bell: "Notifications",
    gearshape: "Settings",
    gear: "Settings",
    "info.circle": "Info",
    lock: "Lock",
    "checkmark.circle": "CheckCircle",
    checkmark: "Check",
    pencil: "Edit",
    trash: "Delete",
    play: "PlayArrow",
    "hand.thumbsup": "ThumbUp",
    wrench: "Build",
    "wrench.and.screwdriver": "Build",
    plus: "Add",
    "plus.circle": "AddCircle",
    "face.smiling": "Face",
    "exclamationmark.triangle": "Warning",
    "square.and.arrow.up": "Share",
    "arrow.clockwise": "Refresh",
}

/** Kotlin's hard keywords, which cannot be a package segment. */
const KOTLIN_KEYWORDS = new Set(
    "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while".split(
        " ",
    ),
)

export function materialIconFor(systemImage) {
    return MATERIAL_ICONS[systemImage.replace(/\.fill$/, "")] ?? "Star"
}

/** Every file under `dir` (relative to the project) ending in `ext`. */
function filesUnder(project, dir, ext) {
    const found = []
    const walk = (rel) => {
        for (const entry of readdirSync(project.abs(rel), { withFileTypes: true })) {
            const child = `${rel}/${entry.name}`
            if (entry.isDirectory()) walk(child)
            else if (child.endsWith(ext)) found.push(child)
        }
    }
    if (project.exists(dir)) walk(dir)
    return found
}

/** Inserts `entry` as the last element of the registry list that `open` starts, one `indent` in from its close. */
function appendEntry(source, open, entry, file, indent) {
    const start = open.exec(source)
    if (start === null) return undefined
    const close = /\n([ \t]*)[\])]\n/.exec(source.slice(start.index + start[0].length - 1))
    if (close === null)
        throw new ScaffoldError(
            `Could not find the end of the screens list in ${file}; add ${entry} by hand.`,
        )
    const at = start.index + start[0].length - 1 + close.index
    return source.slice(0, at) + `\n${close[1]}${indent}${entry}` + source.slice(at)
}

/** Kotlin source with `lines` among its imports, sorted, each once. */
function withImports(source, lines) {
    const block = /^(import [^\n]+\n)+/m.exec(source)
    if (block === null)
        throw new ScaffoldError(`Could not find the imports in ${ANDROID_NAV}; add them by hand.`)
    const imports = [...new Set([...block[0].trimEnd().split("\n"), ...lines])].sort()
    return (
        source.slice(0, block.index) + imports.join("\n") + "\n" + source.slice(block.index + block[0].length)
    )
}

function swiftView(view, id, title, systemImage) {
    return `import SwiftUI

/// ${id}: its entry is in ios/App/AppNav.swift.
struct ${view}: View {
  var body: some View {
    ContentUnavailableView("${title}", systemImage: "${systemImage}", description: Text("Build this screen."))
  }
}
`
}

function composeView(pkg, view, id, title) {
    return `package ${pkg}

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.baseapp.android.view.theme.LocalUiTheme

/** ${id}: its entry is in AppNav.kt (${ANDROID_PACKAGE}). */
@Composable
fun ${view}() {
    val theme = LocalUiTheme.current
    Box(
        modifier = Modifier.fillMaxSize().background(theme.colors.appBg),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = "${title}", color = theme.colors.textPrimary)
    }
}
`
}

/** The registry's state for `id`: "mine" when it is this screen's entry, "absent", or throws when another entry has it. */
function entryState(source, file, idPattern, id, view) {
    const line = source.split("\n").find((text) => idPattern.test(text))
    if (line === undefined) return "absent"
    if (line.includes(`{ ${view}() }`)) return "mine"
    throw new ScaffoldError(`${file} has a screen at ${id} already; pick another name.`)
}

function iosScheme(project) {
    const xcconfig = project.exists("ios/Project.xcconfig") ? project.read("ios/Project.xcconfig") : ""
    return /^APP_SCHEME\s*=\s*(\S+)/m.exec(xcconfig)?.[1] ?? "Development"
}

export function addScreen(project, name, options) {
    requireMatch(
        name,
        /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/,
        "Screen name",
        "letters, digits and dashes, for example runs or order-detail",
    )
    const area = pascal(name).replace(/View$/, "") || pascal(name)
    const view = `${area}View`
    const id = `/${area.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`
    const title = (options.title ?? area.replace(/([a-z0-9])([A-Z])/g, "$1 $2")).replaceAll('"', "'")
    const systemImage = options.icon ?? DEFAULT_ICON
    requireMatch(
        systemImage,
        /^[a-z0-9]+(?:\.[a-z0-9]+)*$/,
        "--icon",
        "an SF Symbol name, for example house or figure.run",
    )
    if (id === SETTINGS_ID)
        throw new ScaffoldError(`${SETTINGS_ID} is the kernel's account settings; pick another name.`)

    const hasIos = project.exists(`${IOS_APP}/IOSApp.swift`) || project.exists(IOS_NAV)
    const hasAndroid = project.exists(`${ANDROID_ROOT}/MainActivity.kt`) || project.exists(ANDROID_NAV)
    if (!hasIos && !hasAndroid) {
        throw new ScaffoldError(
            "This project has no phone app (ios/App or android/); for a web page use `add page`.",
        )
    }

    const manual = []
    const iosFile = `${IOS_APP}/View/${area}/${view}.swift`
    const pkgSegment = area.toLowerCase()
    if (KOTLIN_KEYWORDS.has(pkgSegment))
        throw new ScaffoldError(`"${name}" is a Kotlin keyword; pick another name.`)
    const pkg = `${ANDROID_PACKAGE}.view.${pkgSegment}`
    const androidFile = `${ANDROID_ROOT}/view/${pkgSegment}/${view}.kt`

    // Check both apps before writing anything.
    const plan = []
    if (hasIos) {
        const nav = project.exists(IOS_NAV) ? project.read(IOS_NAV) : undefined
        const state =
            nav === undefined
                ? "absent"
                : entryState(nav, IOS_NAV, new RegExp(`AppScreen\\(id: "${escapeRegExp(id)}"`), id, view)
        const taken = filesUnder(project, IOS_APP, ".swift").find(
            (file) =>
                file !== iosFile &&
                new RegExp(`\\b(?:struct|class|enum|actor|typealias) ${view}\\b`).test(project.read(file)),
        )
        if (taken !== undefined) throw new ScaffoldError(`${view} is taken (${taken}); pick another name.`)
        plan.push(() => {
            project.create(iosFile, swiftView(view, id, title, systemImage))
            const entry = `AppScreen(id: "${id}", title: "${title}", systemImage: "${systemImage}") { ${view}() },`
            const next =
                nav === undefined
                    ? undefined
                    : appendEntry(nav, /static let screens: \[AppScreen\] = \[\n/, entry, IOS_NAV, "  ")
            if (state === "mine") project.unchanged(IOS_NAV)
            else if (next === undefined && nav !== undefined)
                manual.push(`${IOS_NAV} has no screens list: add ${entry} by hand.`)
            else if (next === undefined) {
                manual.push(
                    `${IOS_NAV} is missing (an older project). In ${IOS_SHELL} add ShellNavItem(id: "${id}", label: "${title}", ` +
                        `systemImage: "${systemImage}") to the nav and case "${id}": ${view}() to the switch.`,
                )
            } else project.update(IOS_NAV, next)
        })
    }
    if (hasAndroid) {
        const nav = project.exists(ANDROID_NAV) ? project.read(ANDROID_NAV) : undefined
        const state =
            nav === undefined
                ? "absent"
                : entryState(nav, ANDROID_NAV, new RegExp(`AppScreen\\(id = "${escapeRegExp(id)}"`), id, view)
        const taken = filesUnder(project, ANDROID_ROOT, ".kt").find(
            (file) =>
                file !== androidFile &&
                new RegExp(`\\b(?:(?:data |enum |sealed |abstract |open )?class|object|interface|typealias|fun) ${view}\\b`).test(
                    project.read(file),
                ),
        )
        if (taken !== undefined) throw new ScaffoldError(`${view} is taken (${taken}); pick another name.`)
        const icon = materialIconFor(systemImage)
        plan.push(() => {
            project.create(androidFile, composeView(pkg, view, id, title))
            const entry = `AppScreen(id = "${id}", title = "${title}", icon = Icons.Filled.${icon}) { ${view}() },`
            const next =
                nav === undefined
                    ? undefined
                    : appendEntry(
                          nav,
                          /val screens: List<AppScreen> = listOf\(\n/,
                          entry,
                          ANDROID_NAV,
                          "    ",
                      )
            if (state === "mine") project.unchanged(ANDROID_NAV)
            else if (next === undefined && nav !== undefined)
                manual.push(`${ANDROID_NAV} has no screens list: add ${entry} by hand.`)
            else if (next === undefined) {
                manual.push(
                    `${ANDROID_NAV} is missing (an older project). In ${ANDROID_SHELL} add ShellNavItem(id = "${id}", label = "${title}") ` +
                        `to the nav and "${id}" -> ${view}() to the when (import ${pkg}.${view}).`,
                )
            } else {
                project.update(
                    ANDROID_NAV,
                    withImports(next, [
                        "import androidx.compose.material.icons.Icons",
                        `import androidx.compose.material.icons.filled.${icon}`,
                        `import ${pkg}.${view}`,
                    ]),
                )
            }
        })
    }
    for (const step of plan) step()
    for (const text of manual) project.note(text)

    const both = hasIos && hasAndroid
    return {
        summary: {
            screen: view,
            id,
            title,
            systemImage,
            ios: hasIos,
            android: hasAndroid,
            registered: manual.length === 0,
        },
        usage: [
            `Build ${view}${both ? " on both phones" : ""}; it is a row in the signed-in shell, in AppNav order (the first opens after sign-in).`,
            'Call your routes from it with api.get/post("/api/...") (spaceboy api routing call).',
            hasAndroid && materialIconFor(systemImage) === "Star" && systemImage !== DEFAULT_ICON
                ? `Android has no ${systemImage} icon in Material's core set: it shows Star; change it in AppNav.kt.`
                : undefined,
        ]
            .filter(Boolean)
            .join("\n"),
        next: [
            ...(hasIos
                ? [
                      `xcodebuild -project ios/App.xcodeproj -scheme ${iosScheme(project)} -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`,
                  ]
                : []),
            ...(hasAndroid ? ["cd android && ./gradlew assembleDebug"] : []),
        ],
    }
}
