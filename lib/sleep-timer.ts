import { useSyncExternalStore } from "react";
import { showMessage } from "@/lib/library-store";

export type SleepChoice = "off" | 15 | 30 | 60 | "end";

const ORDER: SleepChoice[] = ["off", 15, 30, 60, "end"];

type Controls = { pause(): void; setStopAfterCurrent(on: boolean): void };

let choice: SleepChoice = "off";
let endsAt: number | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
let snapshot: { choice: SleepChoice; endsAt: number | null } = { choice, endsAt };

function emit() {
  snapshot = { choice, endsAt };
  listeners.forEach((listener) => listener());
}

function clear(controls: Controls) {
  if (timer) clearTimeout(timer);
  timer = null;
  endsAt = null;
  controls.setStopAfterCurrent(false);
}

/** Steps through Off, 15, 30, 60 minutes and End of song. */
export function cycleSleepTimer(controls: Controls) {
  clear(controls);
  choice = ORDER[(ORDER.indexOf(choice) + 1) % ORDER.length];

  if (choice === "end") {
    controls.setStopAfterCurrent(true);
    showMessage("Sleep timer: stops after this song");
  } else if (choice === "off") {
    showMessage("Sleep timer off");
  } else {
    const minutes = choice;
    endsAt = Date.now() + minutes * 60_000;
    timer = setTimeout(() => {
      controls.pause();
      choice = "off";
      endsAt = null;
      timer = null;
      emit();
    }, minutes * 60_000);
    showMessage(`Sleep timer: ${minutes} minutes`);
  }
  emit();
}

/** Called when the engine pauses at the end of a song for the timer. */
export function resetSleepTimer() {
  if (choice !== "end") return;
  choice = "off";
  emit();
}

export function useSleepTimer() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => snapshot,
    () => snapshot,
  );
}
