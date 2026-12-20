"use client";

import { useRef } from "react";
import { tap } from "@/lib/haptics";

const HOLD_MS = 450;
const MOVE_TOLERANCE = 10;

/**
 * Long-press support for rows. Spread the returned handlers on the element. When the
 * hold fires, the click that follows is swallowed so the row doesn't also play.
 */
export function useLongPress(onLongPress: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);

  function cancel() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  }

  return {
    onPointerDown(event: React.PointerEvent) {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      fired.current = false;
      start.current = { x: event.clientX, y: event.clientY };
      timer.current = setTimeout(() => {
        fired.current = true;
        timer.current = null;
        tap("medium");
        onLongPress();
      }, HOLD_MS);
    },
    onPointerMove(event: React.PointerEvent) {
      const origin = start.current;
      if (!origin) return;
      if (
        Math.abs(event.clientX - origin.x) > MOVE_TOLERANCE ||
        Math.abs(event.clientY - origin.y) > MOVE_TOLERANCE
      ) {
        cancel();
      }
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu(event: React.MouseEvent) {
      // Android shows a context menu on long-press; the row's own menu replaces it.
      event.preventDefault();
    },
    onClickCapture(event: React.MouseEvent) {
      if (fired.current) {
        fired.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}

/** A button that also opens something on long-press. */
export function LongPressButton({
  onLongPress,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { onLongPress: () => void }) {
  const handlers = useLongPress(onLongPress);
  return <button {...props} {...handlers} />;
}
