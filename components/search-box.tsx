"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { ClockIcon, CloseIcon, SearchIcon } from "@/components/icons";
import {
  clearSearches,
  forgetSearch,
  rememberSearch,
  useRecentSearches,
} from "@/lib/recent-searches";

const QUICK_PICKS = [
  "Bollywood hits",
  "Lo-fi beats",
  "Punjabi",
  "Chill",
  "Workout",
  "Romantic",
  "Hip hop",
  "90s classics",
];

const SEARCH_DELAY_MS = 350;
const SUGGEST_DELAY_MS = 200;

export function SearchBox() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlQuery = searchParams.get("q") ?? "";
  const [value, setValue] = useState(urlQuery);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [isPending, startTransition] = useTransition();
  const recent = useRecentSearches();

  function pick(term: string) {
    setValue(term);
    rememberSearch(term);
    startTransition(() => {
      router.replace(`/search?q=${encodeURIComponent(term)}`);
    });
  }

  useEffect(() => {
    const q = value.trim();
    if (q === urlQuery) return;

    const timer = setTimeout(() => {
      if (q) rememberSearch(q);
      startTransition(() => {
        router.replace(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
      });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value, urlQuery, router]);

  useEffect(() => {
    const q = value.trim();
    if (!q) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/suggestions?q=${encodeURIComponent(q)}`, {
          signal: controller.signal,
        });
        if (response.ok) setSuggestions(await response.json());
      } catch {
        // Suggestions are optional, so search keeps working without them.
      }
    }, SUGGEST_DELAY_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value]);

  return (
    <div>
      <label className="nm-search mx-auto flex min-h-12 max-w-2xl items-center gap-3 px-5">
        <SearchIcon className="nm-search-icon size-5 shrink-0" />
        <span className="sr-only">Search songs, albums, artists and playlists</span>
        <input
          type="search"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          list="search-suggestions"
          autoComplete="off"
          autoFocus
          enterKeyHint="search"
          onKeyDown={(event) => {
            // Enter hides the keyboard so the results are visible.
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          placeholder="songs, albums, artists"
          className="nm-search-input py-3"
        />
        <datalist id="search-suggestions">
          {suggestions.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      </label>
      <p aria-live="polite" className="nm-muted mt-2 h-4 px-5 text-xs">
        {isPending ? "Searching…" : ""}
      </p>

      {!value.trim() && (
        <div className="mx-auto mt-2 flex max-w-2xl flex-col gap-5">
          {recent.length > 0 && (
            <section>
              <div className="flex items-center justify-between px-1">
                <h2 className="nm-eyebrow">Recent searches</h2>
                <button
                  type="button"
                  onClick={clearSearches}
                  className="nm-link min-h-9 px-2 text-xs"
                >
                  Clear
                </button>
              </div>
              <ul className="mt-2 flex flex-col gap-1">
                {recent.map((term) => (
                  <li key={term} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => pick(term)}
                      className="nm-row nm-song-row min-h-11 flex-1"
                    >
                      <ClockIcon className="size-4 shrink-0 nm-muted" />
                      <span className="truncate text-sm nm-strong">{term}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => forgetSearch(term)}
                      aria-label={`Remove ${term} from recent searches`}
                      className="nm-nav-button grid size-10 shrink-0 place-items-center"
                    >
                      <CloseIcon className="size-4" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h2 className="nm-eyebrow px-1">Quick picks</h2>
            <div className="mt-3 flex flex-wrap gap-3">
              {QUICK_PICKS.map((term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => pick(term)}
                  className="nm-chip nm-raised-sm"
                >
                  {term}
                </button>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
