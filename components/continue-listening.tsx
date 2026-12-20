"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Cover } from "@/components/cover";
import { usePlayer } from "@/components/player-provider";
import { artistNames } from "@/lib/format";
import { openTrackMenu, useLibrary } from "@/lib/library-store";
import type { Track } from "@/lib/music";
import { LongPressButton } from "@/lib/use-long-press";

/** Home's first shelf for signed-in listeners: recent plays and their playlists. */
export function ContinueListening() {
  const { user, playlists } = useLibrary();
  const { playTrack } = usePlayer();
  const [recent, setRecent] = useState<Track[] | null>(null);
  const email = user?.email;

  useEffect(() => {
    if (!email) return;
    const controller = new AbortController();
    fetch("/api/library/history", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : []))
      .then(setRecent)
      .catch(() => {
        if (!controller.signal.aborted) setRecent([]);
      });
    return () => controller.abort();
  }, [email]);

  if (!email) return null;

  return (
    <>
      {recent === null ? (
        <section className="flex flex-col gap-2" aria-busy="true">
          <h2 className="text-lg font-semibold tracking-tight nm-strong">Continue listening</h2>
          <div className="nm-shelf">
            {[0, 1, 2, 3].map((key) => (
              <div key={key} className="nm-well nm-inset h-40 w-32 animate-pulse rounded-2xl" />
            ))}
          </div>
        </section>
      ) : (
        recent.length > 0 && (
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight nm-strong">Continue listening</h2>
            <div className="nm-shelf -mx-1">
              {recent.map((track) => (
                <LongPressButton
                  key={track.videoId}
                  type="button"
                  onLongPress={() => openTrackMenu(track)}
                  onClick={() => playTrack(track, recent)}
                  className="nm-card nm-raised-sm flex w-32 flex-col gap-2 rounded-2xl p-2.5 text-left"
                >
                  <span className="nm-inset-sm block rounded-[12px] p-[2px]">
                    <Cover
                      thumbnails={track.thumbnails}
                      alt=""
                      size={240}
                      className="aspect-square w-full rounded-[10px]"
                    />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold nm-strong">
                      {track.title ?? "Untitled"}
                    </span>
                    <span className="block truncate text-xs nm-muted">
                      {artistNames(track.artists)}
                    </span>
                  </span>
                </LongPressButton>
              ))}
            </div>
          </section>
        )
      )}

      {playlists.length > 0 && (
        <section className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <h2 className="text-lg font-semibold tracking-tight nm-strong">Your playlists</h2>
            <Link href="/library" className="text-sm nm-link">
              See all
            </Link>
          </div>
          <div className="nm-shelf -mx-1">
            {playlists.slice(0, 10).map((playlist) => (
              <Link
                key={playlist.id}
                href={`/library/playlists/${playlist.id}`}
                className="nm-chip nm-raised-sm"
              >
                <span className="max-w-40 truncate">{playlist.name}</span>
                <span className="text-xs nm-muted">{playlist.trackCount}</span>
              </Link>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
