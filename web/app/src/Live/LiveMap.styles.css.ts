import { style, styleVariants } from "@vanilla-extract/css"
import { vars } from "@base/design-system/tokens"

export const map = style({
    position: "relative",
    width: "100%",
    overflow: "hidden",
    borderRadius: vars.radius.lg,
    border: `1px solid ${vars.color.border}`,
    background: vars.color.surface,
    // Leaflet's panes and controls stack up to z-index 1000; keep them under the app's overlays.
    isolation: "isolate",
})

export const canvas = style({
    position: "absolute",
    inset: 0,
})

export const loading = style({
    position: "absolute",
    inset: 0,
    background: vars.color.skeleton,
})

export const marker = style({
    borderRadius: "50%",
    border: `3px solid ${vars.color.surface}`,
    boxShadow: `0 1px 4px ${vars.color.overlay}`,
    boxSizing: "border-box",
})

export const tone = styleVariants({
    accent: { background: vars.color.accent },
    success: { background: vars.color.success },
    danger: { background: vars.color.danger },
    info: { background: vars.color.info },
    warning: { background: vars.color.warning },
})
