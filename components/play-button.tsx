"use client";

import { PauseIcon, PlayIcon } from "@/components/icons";
import { usePlayer } from "@/components/player-provider";
import { tap } from "@/lib/haptics";

export function PlayButton({
  className,
  iconClassName,
}: {
  className: string;
  iconClassName?: string;
}) {
  const { currentTrack, isPlaying, isLoading, togglePlay } = usePlayer();
  const Icon = isPlaying ? PauseIcon : PlayIcon;
  const loading = isLoading && !!currentTrack;

  return (
    <button
      type="button"
      onClick={() => {
        tap();
        togglePlay();
      }}
      disabled={!currentTrack}
      aria-label={loading ? "Loading song" : isPlaying ? "Pause" : "Play"}
      aria-busy={loading || undefined}
      className={`relative ${className}${isPlaying ? " nm-play-glow" : ""}`}
    >
      <Icon className={`${iconClassName ?? ""} nm-play-icon`} />
      {loading && (
        // Spinning ring around the icon while the song is found and buffered.
        <svg
          aria-hidden
          viewBox="0 0 48 48"
          className="pointer-events-none absolute inset-0 size-full animate-spin text-accent motion-reduce:animate-none"
        >
          <circle
            cx="24"
            cy="24"
            r="21"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray="40 92"
            opacity="0.85"
          />
        </svg>
      )}
    </button>
  );
}
