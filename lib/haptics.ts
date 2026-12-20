/**
 * A short buzz for taps that change playback or the library. Works in the Android
 * app (needs the VIBRATE permission) and on Android Chrome; elsewhere it does nothing.
 */
export function tap(kind: "light" | "medium" = "light") {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  try {
    navigator.vibrate(kind === "light" ? 8 : 16);
  } catch {
    // Some browsers throw when vibration is blocked; feedback is optional.
  }
}
