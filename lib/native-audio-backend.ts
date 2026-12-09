import type {
  NativePlaybackState,
  PlayerBackend,
  QueueBackend,
  Repeat,
} from "@/lib/player-engine";
import type { Track } from "@/lib/music";
import { Capacitor, registerPlugin } from "@capacitor/core";

type AudioEvents = {
  onReady(backend: PlayerBackend): void;
  onState(code: number): void;
  onError(): void;
  onLoadFailure(): void;
  onTrack?(index: number, videoId: string | null): void;
  onQueue?(tracks: Track[]): void;
};

type NativeQueueState = {
  isPlaying: boolean;
  playWhenReady?: boolean;
  index: number;
  positionMs: number;
  durationMs: number;
  repeat?: Repeat;
  tracks: Track[];
  apiBase?: string;
};

/** Payload of the plugin's `state`, `track`, `queue` and `error` events. */
type NativeEventPayload = {
  isPlaying?: boolean;
  playWhenReady?: boolean;
  positionMs?: number;
  durationMs?: number;
  index?: number;
  videoId?: string;
  repeat?: Repeat;
  tracks?: Track[];
  message?: string;
};

type NativePlayerPlugin = {
  setQueue(options: {
    apiBase: string;
    tracks: Track[];
    startIndex: number;
    startPositionMs?: number;
  }): Promise<void>;
  appendTracks(options: { apiBase?: string; tracks: Track[] }): Promise<void>;
  replaceUpcoming(options: { apiBase?: string; tracks: Track[] }): Promise<void>;
  skipTo(options: { index: number }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(options: { positionMs?: number; seconds?: number }): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  setRepeat(options: { mode: Repeat }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  getState(): Promise<NativeQueueState>;
  openBatterySettings(): Promise<void>;
  load(options: {
    url: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
  }): Promise<void>;
  addListener(
    eventName: string,
    listener: (data: NativeEventPayload) => void,
  ): Promise<{ remove: () => Promise<void> }>;
};

// Registered here so Capacitor builds the JS proxy for the manually registered native plugin.
const Native = registerPlugin<NativePlayerPlugin>("CapacitorAudioPlayer");

const PLAYING = 1;
const PAUSED = 2;

type TrackMeta = {
  title?: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
};

let currentMeta: TrackMeta = {};
export function setNativeAudioMetadata(meta: TrackMeta) {
  currentMeta = meta;
}

function apiBase() {
  return typeof window === "undefined" ? "" : window.location.origin;
}

/** Reads the session state. Also used on app resume to re-sync the UI. */
export async function getNativePlayerState(): Promise<NativePlaybackState | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const state = await Native.getState();
    if (!state || !Array.isArray(state.tracks) || state.tracks.length === 0) return null;
    return {
      isPlaying: Boolean(state.isPlaying) || Boolean(state.playWhenReady),
      positionMs: Number(state.positionMs) || 0,
      durationMs: Number(state.durationMs) || 0,
      index: Number(state.index) || 0,
      repeat: (state.repeat as Repeat) ?? "off",
      tracks: state.tracks,
      apiBase: state.apiBase,
    };
  } catch {
    return null;
  }
}

/** Creates a native (Media3 session) backend. Call once. */
export function createNativeAudioBackend(element: HTMLElement, events: AudioEvents) {
  if (!Capacitor.isNativePlatform()) {
    events.onLoadFailure();
    return;
  }

  let cachedTime = 0;
  let cachedDuration = 0;

  const backend: PlayerBackend & QueueBackend = {
    load: (videoId) => {
      const url = `${apiBase()}/api/stream/${encodeURIComponent(videoId)}`;
      void Native.load({
        url,
        title: currentMeta.title ?? "",
        artist: currentMeta.artist ?? "",
        album: currentMeta.album ?? "",
        artworkUrl: currentMeta.artworkUrl ?? "",
      }).catch(() => events.onError());
    },
    play: () => {
      void Native.play().catch(() => events.onError());
    },
    pause: () => {
      void Native.pause().catch(() => {});
    },
    seek: (seconds) => {
      cachedTime = Math.max(0, seconds);
      void Native.seek({ positionMs: Math.round(cachedTime * 1000) }).catch(() => {});
    },
    setVolume: (volume) => {
      void Native.setVolume({ volume: Math.round(volume) }).catch(() => {});
    },
    time: () => cachedTime,
    duration: () => cachedDuration,

    // Media3 owns the queue: these calls hand it the playlist and let it advance/fetch alone.
    setQueue: (tracks, index, positionMs = 0) => {
      cachedTime = Math.max(0, positionMs) / 1000;
      cachedDuration = tracks[index]?.durationSeconds ?? 0;
      void Native.setQueue({
        apiBase: apiBase(),
        tracks,
        startIndex: index,
        startPositionMs: Math.max(0, positionMs),
      }).catch(() => events.onError());
    },
    appendTracks: (tracks) => {
      void Native.appendTracks({ apiBase: apiBase(), tracks }).catch(() => {});
    },
    replaceUpcoming: (tracks) => {
      void Native.replaceUpcoming({ apiBase: apiBase(), tracks }).catch(() => {});
    },
    skipTo: (index) => {
      cachedTime = 0;
      void Native.skipTo({ index }).catch(() => events.onError());
    },
    next: () => {
      void Native.next().catch(() => {});
    },
    prev: () => {
      void Native.previous().catch(() => {});
    },
    setRepeat: (mode) => {
      void Native.setRepeat({ mode }).catch(() => {});
    },
  };

  async function pullQueue(): Promise<NativeQueueState | null> {
    try {
      return await Native.getState();
    } catch {
      return null;
    }
  }

  void Native.addListener("state", (data) => {
    if (typeof data?.positionMs === "number") cachedTime = Math.max(0, data.positionMs) / 1000;
    if (typeof data?.durationMs === "number" && data.durationMs > 0) {
      cachedDuration = data.durationMs / 1000;
    }
    const active = Boolean(data?.isPlaying) || Boolean(data?.playWhenReady);
    events.onState(active ? PLAYING : PAUSED);
  });

  void Native.addListener("track", async (data) => {
    const index = typeof data?.index === "number" ? data.index : -1;
    const videoId = typeof data?.videoId === "string" && data.videoId ? data.videoId : null;
    // Native may have added radio songs; make sure JS knows the queue before the index.
    const full = await pullQueue();
    if (full?.tracks?.length) events.onQueue?.(full.tracks);
    if (typeof full?.durationMs === "number" && full.durationMs > 0) {
      cachedDuration = full.durationMs / 1000;
    }
    events.onTrack?.(index >= 0 ? index : (full?.index ?? -1), videoId);
  });

  void Native.addListener("queue", (data) => {
    if (Array.isArray(data?.tracks) && data.tracks.length) {
      events.onQueue?.(data.tracks as Track[]);
    }
  });

  void Native.addListener("error", () => events.onError());

  // keep element reference to avoid unused; no DOM node needed
  void element;

  events.onReady(backend as PlayerBackend);
}
