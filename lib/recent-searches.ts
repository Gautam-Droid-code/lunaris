import { useSyncExternalStore } from "react";

const KEY = "lunaris:recent-searches";
const LIMIT = 8;
const EMPTY: string[] = [];

let cache: string[] | null = null;
const listeners = new Set<() => void>();

function read(): string[] {
  if (cache) return cache;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    cache = Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    cache = [];
  }
  return cache;
}

function write(list: string[]) {
  cache = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Private mode or full storage: recents just won't persist.
  }
  listeners.forEach((listener) => listener());
}

/**
 * Remembers a search. Typing "arij", then "arijit" keeps only "arijit", so the
 * debounced in-between searches don't fill the list.
 */
export function rememberSearch(term: string) {
  const clean = term.trim();
  if (clean.length < 2) return;
  const lower = clean.toLowerCase();
  const rest = read().filter((item) => {
    const other = item.toLowerCase();
    return other !== lower && !lower.startsWith(other) && !other.startsWith(lower);
  });
  write([clean, ...rest].slice(0, LIMIT));
}

export function forgetSearch(term: string) {
  write(read().filter((item) => item !== term));
}

export function clearSearches() {
  write([]);
}

export function useRecentSearches(): string[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read,
    () => EMPTY,
  );
}
