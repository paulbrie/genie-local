"use client"

import * as React from "react"
import { createPortal } from "react-dom"

import { Z_MENUS } from "@/lib/z-layers"

/**
 * A hand-made menu or popover (the Spiridush menu, the sessions list), drawn in <body> in the menus' layer (Z_MENUS,
 * z-layers.ts), so nothing around the control that opened it can cover it: not a terminal window, however recently
 * raised, nor the sidebar's or the top bar's own layer, which it would otherwise be held in. Placed fixed, `offset` px
 * under `anchor`, by its left edge (`align: "start"`) or its right edge (`"end"`), and again when the window is resized.
 * The element is the caller's (role, class, handlers); `ref` is required, as a click in the layer is outside the
 * anchor's part of the page: an outside-click check has to ask it too.
 */
function MenuLayer({
  anchor,
  align = "start",
  offset = 4,
  ref,
  style,
  ...props
}: Omit<React.ComponentProps<"div">, "ref"> & {
  anchor: React.RefObject<HTMLElement | null>
  ref: React.RefObject<HTMLDivElement | null>
  align?: "start" | "end"
  offset?: number
}) {
  // (placed before it's painted, and on a resize, straight on the element: no render for it)
  React.useLayoutEffect(() => {
    const place = () => {
      const el = ref.current
      const r = anchor.current?.getBoundingClientRect()
      if (!el || !r) return
      el.style.top = `${r.bottom + offset}px`
      el.style.left = align === "start" ? `${r.left}px` : ""
      el.style.right = align === "end" ? `${window.innerWidth - r.right}px` : ""
    }
    place()
    window.addEventListener("resize", place)
    return () => window.removeEventListener("resize", place)
  }, [anchor, ref, align, offset])
  return createPortal(
    <div ref={ref} data-slot="menu-layer" style={{ ...style, position: "fixed", zIndex: Z_MENUS }} {...props} />,
    document.body
  )
}

export { MenuLayer }
