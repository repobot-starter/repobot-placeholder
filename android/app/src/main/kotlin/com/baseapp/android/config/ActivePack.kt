package com.baseapp.android.config

/**
 * The pack this checkout was composed with — the native twin of
 * `packs/active.json`. The web app reads that JSON at build time; the native
 * apps need a compiled constant, so `scripts/compose-pack.sh` stamps this
 * file when composing a template repo. In the kernel repo it stays "blank".
 *
 * `RootView` switches the home surface on this key: the client-only
 * blank pack renders its surface without the kernel sign-in flow, while
 * full-stack packs (auth) land on the kernel Identity flow.
 */
object ActivePack {
    const val KEY = "blank"

    /**
     * The blank pack's surface never touches the backend; its builds may
     * carry an entirely empty backend config (see
     * ConfigLoader.clientOnlyPlaceholder).
     */
    val isClientOnly: Boolean
        get() = KEY == "blank"
}
