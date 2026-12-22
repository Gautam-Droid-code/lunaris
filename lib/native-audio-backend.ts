import type { PlayerBackend, QueueSnapshot } from "@/lib/player-engine";
import { Capacitor } from "@capacitor/core";
import type { Track } from "@/lib/music";

type AudioEvents = {
  onReady(backend: PlayerBackend): void;
  onState(code: number): void;
  onError(): void;
  onLoadFailure(): void;
  onNext?(): void;
  onPrev?(): void;
  onTrackChanged?(index: number, videoId: string, version: number, resync?: boolean): void;
  onQueueExtended?(tracks: Track[]): void;
  onSkipped?(title: string): void;
  onGaveUp?(): void;
};

const PLAYING = 1;
const PAUSED = 2;
const ENDED = 0;
const BUFFERING = 3;

/** Song details for the phone's notification and lock screen, taken from the song being loaded. */
function metaFor(track?: Track) {
  const thumbs = track?.thumbnails?.filter((t) => t.url) ?? [];
  return {
    title: track?.title ?? "",
    artist:
      track?.artists
        ?.map((a) => a.name)
        .filter(Boolean)
        .join(", ") ?? "",
    album: track?.album?.name ?? "",
    artworkUrl: thumbs.at(-1)?.url ?? "",
    durationSeconds: track?.durationSeconds ?? 0,
  };
}

function getPlugin(): any {
  return (Capacitor as any).Plugins?.CapacitorAudioPlayer;
}

/** Creates a native (Capacitor/ExoPlayer) backend. Call once. */
export function createNativeAudioBackend(element: HTMLElement, events: AudioEvents) {
  const plugin = getPlugin();
  if (!plugin) {
    events.onLoadFailure();
    return;
  }

  let cachedTime = 0;
  let cachedDuration = 0;

  const backend: PlayerBackend = {
    load: (videoId, track) => {
      const url = `${window.location.origin}/api/stream/${encodeURIComponent(videoId)}`;
      cachedTime = 0;
      cachedDuration = track?.durationSeconds ?? 0;
      plugin
        .load({ url, ...metaFor(track) })
        .then(() => plugin.play())
        .catch(() => events.onError());
    },
    play: () => {
      void plugin.play().catch(() => events.onError());
    },
    pause: () => {
      void plugin.pause();
    },
    seek: (seconds) => {
      void plugin.seek({ seconds });
    },
    setVolume: (volume) => {
      void plugin.setVolume({ volume: Math.round(volume) });
    },
    time: () => cachedTime,
    duration: () => cachedDuration,
    syncQueue: (snapshot: QueueSnapshot) => {
      // The phone keeps its own copy so it can move to the next song with the screen off.
      void plugin
        .setQueue({
          tracks: snapshot.tracks.map((track) => {
            const meta = metaFor(track);
            return {
              videoId: track.videoId,
              title: meta.title,
              artist: meta.artist,
              albumName: meta.album,
              artworkUrl: meta.artworkUrl,
              durationSeconds: meta.durationSeconds,
            };
          }),
          index: snapshot.index,
          repeat: snapshot.repeat,
          autoAdvance: snapshot.autoAdvance,
          stopAfterCurrent: snapshot.stopAfterCurrent,
          version: snapshot.version,
          base: window.location.origin,
        })
        .catch(() => {});
    },
  };

  plugin.addListener("state", (data: any) => {
    const s = data?.state;
    if (s === "playing") events.onState(PLAYING);
    else if (s === "paused") events.onState(PAUSED);
    else if (s === "ended") events.onState(ENDED);
    else if (s === "buffering") events.onState(BUFFERING);
    else if (s === "error") events.onError();
  });
  plugin.addListener("next", () => events.onNext?.());
  plugin.addListener("prev", () => events.onPrev?.());
  plugin.addListener("time", (data: any) => {
    if (typeof data?.value === "number") cachedTime = data.value;
  });
  plugin.addListener("duration", (data: any) => {
    if (typeof data?.value === "number") cachedDuration = data.value;
  });
  plugin.addListener("error", () => events.onError());
  plugin.addListener("trackChanged", (data: any) => {
    if (typeof data?.index === "number" && typeof data?.videoId === "string") {
      events.onTrackChanged?.(data.index, data.videoId, Number(data.version ?? 0));
    }
  });
  plugin.addListener("queueExtended", (data: any) => {
    if (Array.isArray(data?.tracks)) events.onQueueExtended?.(data.tracks as Track[]);
  });
  plugin.addListener("skipped", (data: any) => events.onSkipped?.(String(data?.title ?? "")));
  plugin.addListener("gaveUp", () => events.onGaveUp?.());

  // Android slows the page down in the background; when it comes back, catch up with the
  // song the phone is actually on.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    plugin
      .getQueueState()
      .then((r: any) => {
        if (typeof r?.index === "number" && typeof r?.videoId === "string") {
          events.onTrackChanged?.(r.index, r.videoId, Number(r.version ?? 0), true);
        }
        if (typeof r?.time === "number") cachedTime = r.time;
      })
      .catch(() => {});
  });

  const poll = window.setInterval(() => {
    plugin
      .getCurrentTime()
      .then((r: any) => {
        if (typeof r?.value === "number") cachedTime = r.value;
      })
      .catch(() => {});
    plugin
      .getDuration()
      .then((r: any) => {
        if (typeof r?.value === "number") cachedDuration = r.value;
      })
      .catch(() => {});
  }, 500);

  // keep element reference to avoid unused; no DOM node needed
  void element;

  events.onReady(backend);

  // store cleanup on element for potential unmount
  (element as any).__nativePoll = poll;
}
