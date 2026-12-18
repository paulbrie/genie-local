"use client"

import * as React from "react"
import { createPortal } from "react-dom"

import { type Box, placeMenu } from "@/lib/menu-place"
import { Z_MENUS } from "@/lib/z-layers"

/** What's visible of the window, in the coordinates `position: fixed` uses: the visual viewport where there is one. */
function viewportBox(): Box {
  const v = window.visualViewport
  if (v) return { x: v.offsetLeft, y: v.offsetTop, w: v.width, h: v.height }
  const d = document.documentElement
  return { x: 0, y: 0, w: d.clientWidth, h: d.clientHeight }
}

/**
 * A hand-made menu or popover (the Spiridush menu, the sessions list, the wallpaper's right-click menu, a board's),
 * drawn in <body> in the menus' layer (Z_MENUS, z-layers.ts), so nothing around the control that opened it can cover
 * it: not a terminal window, however recently raised, nor the sidebar's or the top bar's own layer, which it would
 * otherwise be held in. Placed fixed by placeMenu (lib/menu-place.ts), which keeps it inside the window, 8 px from its
 * edges: either at the pointer (`at`: a right-click's clientX / clientY), or `offset` px under `anchor`, by its left
 * edge (`align: "start"`) or its right edge (`"end"`); over it, or on the side with more room, where the window ends.
 * Taller than the room it has, its height is capped and it scrolls inside. Measured and placed before it's painted
 * (so it never shows in the wrong place first), and again when it changes size, the window is resized, or the phone's
 * visible part moves (the keyboard, a pinch zoom). A `role="menu"` gets the arrow keys, Home and End between its
 * items, each scrolled into view. The element is the caller's (role, class, handlers); `ref` is required, as a click
 * in the layer is outside the anchor's part of the page: an outside-click check has to ask it too.
 */
function MenuLayer({
  anchor,
  at,
  align = "start",
  offset = anchor ? 4 : 0,
  ref,
  style,
  onKeyDown,
  ...props
}: Omit<React.ComponentProps<"div">, "ref"> & {
  ref: React.RefObject<HTMLDivElement | null>
  align?: "start" | "end"
  offset?: number
} & (
    | { anchor: React.RefObject<HTMLElement | null>; at?: never }
    | { at: { x: number; y: number }; anchor?: never }
  )) {
  const x = at?.x
  const y = at?.y
  // (placed before it's painted, and again when needed, straight on the element: no render for it)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const place = () => {
      const r = x === undefined || y === undefined ? anchor?.current?.getBoundingClientRect() : null
      const box = r ? { x: r.left, y: r.top, w: r.width, h: r.height } : x !== undefined && y !== undefined ? { x, y, w: 0, h: 0 } : null
      if (!box) return
      // (measured as it is, uncapped, from the corner: a width that shrinks to fit has the whole window to fit in)
      el.style.left = "0px"
      el.style.top = "0px"
      el.style.maxHeight = ""
      el.style.maxWidth = ""
      const p = placeMenu(box, { w: el.offsetWidth, h: el.offsetHeight }, viewportBox(), { align, offset })
      el.style.left = `${p.left}px`
      el.style.top = `${p.top}px`
      if (p.maxHeight !== null) el.style.maxHeight = `${p.maxHeight}px`
      if (p.maxWidth !== null) el.style.maxWidth = `${p.maxWidth}px`
    }
    place()
    // (its own size changes too: a list that loads, a row added; setting the same size again reports nothing)
    const ro = new ResizeObserver(place)
    ro.observe(el)
    const vv = window.visualViewport
    window.addEventListener("resize", place)
    vv?.addEventListener("resize", place)
    vv?.addEventListener("scroll", place)
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", place)
      vv?.removeEventListener("resize", place)
      vv?.removeEventListener("scroll", place)
    }
  }, [anchor, x, y, ref, align, offset])

  const keys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented || props.role !== "menu" || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])')]
    if (!items.length) return
    e.preventDefault()
    const i = items.indexOf(document.activeElement as HTMLElement)
    const n = items.length
    const to = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowDown" ? (i + 1) % n : i < 0 ? n - 1 : (i - 1 + n) % n
    items[to].focus({ preventScroll: true })
    items[to].scrollIntoView({ block: "nearest" })
  }

  return createPortal(
    <div
      ref={ref}
      data-slot="menu-layer"
      onKeyDown={keys}
      style={{ overflowY: "auto", overscrollBehavior: "contain", ...style, position: "fixed", zIndex: Z_MENUS }}
      {...props}
    />,
    document.body
  )
}

export { MenuLayer }
