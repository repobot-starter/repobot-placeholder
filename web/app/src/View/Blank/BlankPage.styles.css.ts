import { keyframes, style } from "@vanilla-extract/css"

// The blank pack owns its art palette (packs own their art; see
// check-theme-hardcoding.mjs): Spaceboy's One Bit colours, black, bone,
// ash and lime, since this page says the app is live on Spaceboy.
const ground = "#0a0a09"
const bone = "#ece8db"
const ash = "#8c887b"
const lime = "#c6f432"
const mono = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace'

const blink = keyframes({
    "0%, 49%": { opacity: 1 },
    "50%, 100%": { opacity: 0 },
})

export const page = style({
    position: "relative",
    minHeight: "100svh",
    margin: 0,
    padding: "0 16px",
    boxSizing: "border-box",
    background: ground,
    color: bone,
    display: "grid",
    placeItems: "center",
    fontFamily: mono,
})

export const column = style({
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 14,
    maxWidth: 560,
})

export const name = style({
    margin: 0,
    display: "flex",
    alignItems: "center",
    gap: 10,
    fontSize: "clamp(28px, 6vw, 44px)",
    fontWeight: 600,
    letterSpacing: "-0.01em",
    lineHeight: 1.1,
    overflowWrap: "anywhere",
})

// A block text cursor after the name: the app is ready for what comes next.
export const cursor = style({
    flex: "none",
    display: "inline-block",
    width: "0.42em",
    height: "0.9em",
    background: lime,
    animation: `${blink} 1.05s steps(1, end) infinite`,
    "@media": {
        "(prefers-reduced-motion: reduce)": {
            animation: "none",
        },
    },
})

export const line = style({
    margin: 0,
    fontSize: 16,
    lineHeight: 1.5,
    color: bone,
})

export const link = style({
    display: "inline-flex",
    alignItems: "center",
    minHeight: 44,
    fontSize: 13,
    color: ash,
    textDecoration: "underline",
    textUnderlineOffset: 3,
    selectors: {
        "&:hover, &:focus-visible": { color: lime },
    },
})
