// A region of the screen that takes the focus, keys, clicks and the wheel, and draws itself: the conversation and the
// team. Built on tui's definePrimitive, so Tab, a click and app.focus move the focus to it as to tui's own parts.

import { definePrimitive, type Frame, type Key, type PrimitiveContext, type Rect, type RootProps } from "tui";

export interface PaneProps extends RootProps {
  draw: (rect: Rect, focused: boolean, frame: Frame) => void;
  onKey?: (key: Key) => boolean;
  onMouse?: (key: Key, rect: Rect) => boolean;
  onWheel?: (key: Key, rect: Rect) => boolean;
}

export const Pane = definePrimitive({
  name: "pane",
  state: (_context: PrimitiveContext<PaneProps>) => ({}),
  api: () => ({}),
  slots: (slot, Root) => {
    const View = slot("view", {
      focusable: true,
      keys: (key, part) => part.props.onKey?.(key) ?? false,
      mouse: (key, part) => part.props.onMouse?.(key, part.rect) ?? false,
      wheel: (key, part) => part.props.onWheel?.(key, part.rect) ?? false,
      draw: (part) => part.props.draw(part.rect, part.focused, part.frame),
    });
    return { Root, View };
  },
});
