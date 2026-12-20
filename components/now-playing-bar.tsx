"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Cover } from "@/components/cover";
import { NextIcon } from "@/components/icons";
import { PlayButton } from "@/components/play-button";
import { PlayerSlot, usePlayer } from "@/components/player-provider";
import { useRoomSyncState } from "@/components/room-sync-provider";
import { useCurrentRoom } from "@/lib/room-store";
import { artistNames } from "@/lib/format";
import { tap } from "@/lib/haptics";

const SWIPE_X = 64;
const SWIPE_UP = 48;

export function NowPlayingBar() {
  const pathname = usePathname();
  const router = useRouter();
  const { currentTrack: track, notice, currentTime, duration, next, prev } = usePlayer();
  const { needsTap, unlock, isLeader } = useRoomSyncState();
  const { room } = useCurrentRoom();
  const isFollower = !!room && !isLeader;

  // Swipe left/right to skip, up to open the full player.
  const origin = useRef<{ x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const [dragX, setDragX] = useState(0);

  // The Now Playing screen holds the player itself.
  if (!track || pathname.startsWith("/now-playing")) return null;

  const artist = artistNames(track.artists);
  const title = track.title ?? "Untitled";
  const tapToJoin = needsTap && !!track;
  const percent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const href = `/now-playing/${track.videoId}`;

  function onPointerDown(event: React.PointerEvent) {
    if (tapToJoin) return;
    origin.current = { x: event.clientX, y: event.clientY };
    swiped.current = false;
  }

  function onPointerMove(event: React.PointerEvent) {
    const start = origin.current;
    if (!start || isFollower) return;
    const dx = event.clientX - start.x;
    if (Math.abs(dx) > 8) setDragX(Math.max(-120, Math.min(120, dx)));
  }

  function onPointerUp(event: React.PointerEvent) {
    const start = origin.current;
    origin.current = null;
    setDragX(0);
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!isFollower && Math.abs(dx) > SWIPE_X && Math.abs(dx) > Math.abs(dy)) {
      swiped.current = true;
      tap();
      if (dx < 0) next();
      else prev();
    } else if (dy < -SWIPE_UP && Math.abs(dy) > Math.abs(dx)) {
      swiped.current = true;
      router.push(href);
    }
  }

  return (
    <div className="fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-10 px-3 lg:bottom-4">
      <div
        className={`nm-mini-player nm-raised-sm mx-auto max-w-md touch-none select-none p-2 pb-1.5 lg:max-w-2xl ${
          tapToJoin ? "nm-accent" : ""
        }`}
        onClick={tapToJoin ? unlock : undefined}
        role={tapToJoin ? "button" : undefined}
        aria-label={tapToJoin ? "Tap to join the session" : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          origin.current = null;
          setDragX(0);
        }}
      >
        <div className="flex items-center gap-2 pr-1">
          <Link
            href={tapToJoin ? "#" : href}
            aria-label={`Open ${title} by ${artist}`}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl"
            style={{
              transform: dragX ? `translateX(${dragX * 0.5}px)` : undefined,
              opacity: dragX ? 1 - Math.abs(dragX) / 240 : undefined,
            }}
            onClick={(event) => {
              if (tapToJoin || swiped.current) {
                event.preventDefault();
                swiped.current = false;
              }
            }}
          >
            <div className="nm-mini-thumb nm-inset-sm shrink-0">
              <PlayerSlot className="h-[48px] w-[85px] overflow-hidden rounded-[12px]">
                <Cover thumbnails={track.thumbnails} alt="" size={192} className="size-full" />
              </PlayerSlot>
            </div>
            <span className="min-w-0">
              <span className="nm-mini-title track-title block truncate text-sm font-medium">
                {title}
              </span>
              <span role="status" className="nm-mini-subtitle block truncate text-xs">
                {tapToJoin
                  ? "Tap to join the group session"
                  : isFollower
                    ? "Listening in sync"
                    : (notice ?? artist)}
              </span>
            </span>
          </Link>
          {!isFollower && (
            <>
              <PlayButton className="nm-mini-play nm-raised-sm grid size-11 shrink-0 place-items-center" />
              <button
                type="button"
                onClick={() => {
                  tap();
                  next();
                }}
                aria-label="Next song"
                className="nm-nav-button nm-raised-sm grid size-11 shrink-0 place-items-center"
              >
                <NextIcon className="size-4" />
              </button>
            </>
          )}
        </div>
        <div
          className="nm-mini-progress mx-2 mt-1.5"
          role="progressbar"
          aria-label="Song progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      </div>
    </div>
  );
}
