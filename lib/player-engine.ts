import type { Track } from "@/lib/music";

export type Repeat = "off" | "all" | "one";

export type PlayerState = {
  currentTrack: Track | null;
  queue: Track[];
  index: number;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  shuffle: boolean;
  repeat: Repeat;
  notice: string | null;
  followMode: boolean;
};

/** The parts of a video player the engine needs. YouTube implements this in the browser. */
export type PlayerBackend = {
  load(videoId: string): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  time(): number;
  duration(): number;
};

/**
 * Extra capability for backends that own the queue themselves (the Android Media3 session).
 * When present the engine stops advancing, extending and seeking by video id on its own.
 */
export type QueueBackend = {
  setQueue(tracks: Track[], index: number, positionMs?: number): void;
  appendTracks(tracks: Track[]): void;
  replaceUpcoming(tracks: Track[]): void;
  skipTo(index: number): void;
  next(): void;
  prev(): void;
  setRepeat(mode: Repeat): void;
};

export type NativePlaybackState = {
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  index: number;
  repeat: Repeat;
  tracks: Track[];
  apiBase?: string;
};

type QueuePlayerBackend = PlayerBackend & QueueBackend;

// Values of YT.PlayerState.
const PLAYING = 1;
const PAUSED = 2;
const ENDED = 0;
const BUFFERING = 3;

const POLL_MS = 500;
const RESTART_AFTER_SECONDS = 3;
const MAX_SKIPS_IN_A_ROW = 5;
const NOTICE_MS = 5000;

const REPEAT_ORDER: Repeat[] = ["off", "all", "one"];

function asQueueBackend(backend: PlayerBackend | null): QueuePlayerBackend | null {
  if (!backend) return null;
  const candidate = backend as Partial<QueueBackend>;
  return typeof candidate.setQueue === "function" ? (backend as QueuePlayerBackend) : null;
}

export const initialState: PlayerState = {
  currentTrack: null,
  queue: [],
  index: -1,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: 100,
  shuffle: false,
  repeat: "off",
  notice: null,
  followMode: false,
};

function shuffled<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function createPlayer(
  fetchRadio: (videoId: string) => Promise<Track[]>,
  onTrackStart?: (track: Track) => void,
) {
  let state = initialState;
  let backend: PlayerBackend | null = null;
  let pendingVideoId: string | null = null;
  const listeners = new Set<() => void>();

  // Each new queue gets a version, so a slow radio response can't join a later queue.
  let queueVersion = 0;
  let unshuffledQueue: Track[] | null = null;
  let extension: { version: number; promise: Promise<void> } | null = null;
  let lastExtensionKey = "";

  let skips = 0;
  let startAnnounced = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;

  function update(patch: Partial<PlayerState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  function showNotice(notice: string) {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => update({ notice: null }), NOTICE_MS);
    update({ notice });
  }

  function poll() {
    if (!backend) return;
    const currentTime = backend.time();
    const duration = backend.duration() || state.duration;
    if (currentTime !== state.currentTime || duration !== state.duration) {
      update({ currentTime, duration });
    }
  }

  function startPolling() {
    if (pollTimer === null) pollTimer = setInterval(poll, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  }

  function queueBackend(): QueuePlayerBackend | null {
    return asQueueBackend(backend);
  }

  function extend(force = false): Promise<void> {
    if (queueBackend()) return Promise.resolve();
    if (extension?.version === queueVersion) return extension.promise;

    const key = `${queueVersion}:${state.queue.length}`;
    const seed = state.queue.at(-1);
    if (!seed || (!force && key === lastExtensionKey)) return Promise.resolve();
    lastExtensionKey = key;

    const version = queueVersion;
    const promise = fetchRadio(seed.videoId)
      .then((tracks) => {
        if (version !== queueVersion) return;
        const seen = new Set(state.queue.map((track) => track.videoId));
        const fresh = tracks.filter((track) => {
          if (seen.has(track.videoId)) return false;
          seen.add(track.videoId);
          return true;
        });
        if (fresh.length === 0) return;
        unshuffledQueue?.push(...fresh);
        update({ queue: [...state.queue, ...fresh] });
      })
      .catch(() => {
        // The current track keeps playing; the queue just stops when it runs out.
      })
      .finally(() => {
        if (extension?.promise === promise) extension = null;
      });
    extension = { version, promise };
    return promise;
  }

  function extendIfNearEnd() {
    if (queueBackend()) return;
    if (state.repeat !== "all" && state.index >= state.queue.length - 2) void extend();
  }

  function start(index: number, requeue = false) {
    const track = state.queue[index];
    if (!track) return;
    startAnnounced = false;
    update({
      currentTrack: track,
      index,
      currentTime: 0,
      duration: track.durationSeconds ?? 0,
    });
    const native = queueBackend();
    if (native) {
      if (requeue) native.setQueue(state.queue, index, 0);
      else native.skipTo(index);
      return;
    }
    if (backend) backend.load(track.videoId);
    else pendingVideoId = track.videoId;
    extendIfNearEnd();
  }

  async function advance() {
    const native = queueBackend();
    if (native) {
      native.next();
      return;
    }
    const { index, queue, repeat } = state;
    if (index + 1 < queue.length) return start(index + 1);
    if (repeat === "all") return start(0);

    const version = queueVersion;
    await extend(true);
    if (version !== queueVersion || state.index !== index) return;
    if (index + 1 < state.queue.length) start(index + 1);
    else showNotice("That's the end of the queue");
  }

  function handleEnded() {
    if (queueBackend()) {
      // Native already advanced (or the queue really is finished).
      update({ isPlaying: false });
      return;
    }
    if (state.repeat === "one") {
      startAnnounced = false;
      backend?.seek(0);
      backend?.play();
    } else {
      void advance();
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,

    connect(player: PlayerBackend) {
      backend = player;
      player.setVolume(state.volume);
      if (pendingVideoId) player.load(pendingVideoId);
      pendingVideoId = null;
    },

    handleState(code: number) {
      if (code === BUFFERING) return;
      const isPlaying = code === PLAYING;
      if (state.isPlaying !== isPlaying) update({ isPlaying });

      if (isPlaying) {
        skips = 0;
        startPolling();
        if (!startAnnounced && state.currentTrack) {
          startAnnounced = true;
          onTrackStart?.(state.currentTrack);
        }
        return;
      }
      stopPolling();
      if (code === PAUSED) poll();
      if (code === ENDED) handleEnded();
    },

    /** Called when a video can't play, usually because its owner blocks embedding. */
    handleError() {
      if (queueBackend()) {
        // The native session skips failed items itself.
        showNotice(`Skipped “${state.currentTrack?.title ?? "that song"}”, it can't play here`);
        return;
      }
      skips += 1;
      if (skips >= MAX_SKIPS_IN_A_ROW) {
        skips = 0;
        stopPolling();
        update({ isPlaying: false });
        showNotice("These songs can't play here");
        return;
      }
      showNotice(`Skipped “${state.currentTrack?.title ?? "that song"}”, it can't play here`);
      void advance();
    },

    handleLoadFailure() {
      showNotice("Couldn't load the YouTube player");
    },

    playTrack(track: Track, queue?: Track[]) {
      if (state.followMode) return;
      const isCurrent = state.currentTrack?.videoId === track.videoId;
      if (isCurrent && !queue) {
        if (!state.isPlaying) backend?.play();
        return;
      }

      let list = queue ?? [track];
      let index = list.indexOf(track);
      if (index < 0) index = list.findIndex((item) => item.videoId === track.videoId);
      if (index < 0) {
        list = [track, ...list];
        index = 0;
      }

      queueVersion += 1;
      unshuffledQueue = null;
      skips = 0;
      if (state.shuffle) {
        unshuffledQueue = [...list];
        list = [track, ...shuffled(list.filter((_, i) => i !== index))];
        index = 0;
      }

      if (isCurrent) {
        update({ queue: list, index, currentTrack: list[index] });
        queueBackend()?.replaceUpcoming(list.slice(index + 1));
        extendIfNearEnd();
        if (!state.isPlaying) backend?.play();
        return;
      }
      update({ queue: list });
      start(index, true);
    },

    togglePlay() {
      if (state.followMode) return;
      if (!state.currentTrack) return;
      if (state.isPlaying) backend?.pause();
      else backend?.play();
    },

    next() {
      if (state.followMode) return;
      if (state.currentTrack) void advance();
    },

    prev() {
      if (state.followMode) return;
      if (!state.currentTrack) return;
      const native = queueBackend();
      if (native) {
        native.prev();
        if (state.currentTime > RESTART_AFTER_SECONDS || state.index <= 0) {
          update({ currentTime: 0 });
        } else {
          const index = state.index - 1;
          const track = state.queue[index];
          if (track) {
            startAnnounced = false;
            update({ index, currentTrack: track, currentTime: 0, duration: track.durationSeconds ?? 0 });
          }
        }
        return;
      }
      if (state.currentTime > RESTART_AFTER_SECONDS || state.index <= 0) {
        backend?.seek(0);
        update({ currentTime: 0 });
      } else {
        start(state.index - 1);
      }
    },

    seek(seconds: number) {
      if (state.followMode) return;
      const currentTime = Math.max(0, seconds);
      backend?.seek(currentTime);
      update({ currentTime });
    },

    setVolume(volume: number) {
      const clamped = Math.min(100, Math.max(0, volume));
      backend?.setVolume(clamped);
      update({ volume: clamped });
    },

    toggleShuffle() {
      const shuffle = !state.shuffle;
      const { queue, index } = state;
      let nextQueue = queue;
      let nextIndex = index;
      if (shuffle) {
        unshuffledQueue = [...queue];
        const played = queue.slice(0, index + 1);
        nextQueue = [...played, ...shuffled(queue.slice(index + 1))];
        update({ shuffle, queue: nextQueue });
      } else if (unshuffledQueue) {
        const restored = unshuffledQueue;
        unshuffledQueue = null;
        nextIndex = state.currentTrack ? restored.indexOf(state.currentTrack) : index;
        nextQueue = restored;
        update({ shuffle, queue: restored, index: nextIndex });
      } else {
        update({ shuffle });
      }
      const native = queueBackend();
      if (native) native.replaceUpcoming(nextQueue.slice(nextIndex + 1));
    },

    toggleRepeat() {
      const next = (REPEAT_ORDER.indexOf(state.repeat) + 1) % REPEAT_ORDER.length;
      const mode = REPEAT_ORDER[next];
      update({ repeat: mode });
      const native = queueBackend();
      if (native) native.setRepeat(mode);
      else if (state.currentTrack) extendIfNearEnd();
    },

    setFollowMode(on: boolean) {
      if (state.followMode === on) return;
      update({ followMode: on });
    },

    remoteLoad(track: Track) {
      if (!track) return;
      queueVersion += 1;
      unshuffledQueue = null;
      skips = 0;
      update({ queue: [track], index: 0, currentTrack: track, currentTime: 0, duration: track.durationSeconds ?? 0 });
      const native = queueBackend();
      if (native) native.setQueue([track], 0, 0);
      else if (backend) backend.load(track.videoId);
      else pendingVideoId = track.videoId;
    },

    remotePlay() {
      backend?.play();
    },

    remotePause() {
      backend?.pause();
    },

    remoteSeek(seconds: number) {
      const currentTime = Math.max(0, seconds);
      backend?.seek(currentTime);
      update({ currentTime });
    },

    /** Jump playback to the track at the given queue index. */
    jumpTo(index: number) {
      if (index < 0 || index >= state.queue.length) return;
      start(index);
    },

    /** Remove the track at the given queue index from the queue. */
    removeFromQueue(index: number) {
      if (index < 0 || index >= state.queue.length) return;
      const newQueue = [...state.queue];
      newQueue.splice(index, 1);
      unshuffledQueue = null;
      queueVersion += 1;
      if (index === state.index) {
        if (newQueue.length === 0) {
          update({ queue: newQueue, index: -1, currentTrack: null, isPlaying: false });
          backend?.pause();
          return;
        }
        const newIndex = Math.min(state.index, newQueue.length - 1);
        update({ queue: newQueue });
        start(newIndex, true);
      } else {
        const newIndex = index < state.index ? state.index - 1 : state.index;
        update({ queue: newQueue, index: newIndex, currentTrack: state.currentTrack });
        queueBackend()?.replaceUpcoming(newQueue.slice(newIndex + 1));
      }
    },

    /** Move a queued track from one index to another. */
    reorderQueue(from: number, to: number) {
      if (from < 0 || to < 0 || from >= state.queue.length || to >= state.queue.length || from === to) return;
      const newQueue = [...state.queue];
      const [moved] = newQueue.splice(from, 1);
      newQueue.splice(to, 0, moved);
      let newIndex = state.index;
      if (state.index === from) newIndex = to;
      else if (from < state.index && to >= state.index) newIndex = state.index - 1;
      else if (from > state.index && to <= state.index) newIndex = state.index + 1;
      unshuffledQueue = null;
      queueVersion += 1;
      update({ queue: newQueue, index: newIndex, currentTrack: newQueue[newIndex] ?? state.currentTrack });
      queueBackend()?.replaceUpcoming(newQueue.slice(newIndex + 1));
    },

    /** Clear all upcoming tracks, keeping the current one playing. */
    clearQueue() {
      if (!state.currentTrack) {
        update({ queue: [], index: -1, currentTrack: null });
        return;
      }
      const current = state.currentTrack;
      unshuffledQueue = null;
      queueVersion += 1;
      update({ queue: [current], index: 0, currentTrack: current });
      queueBackend()?.replaceUpcoming([]);
    },

    /** Native moved to another queue item; mirror it without touching the player. */
    syncTrack(index: number, videoId?: string | null) {
      let targetIndex = index;
      if (videoId && state.queue[targetIndex]?.videoId !== videoId) {
        const found = state.queue.findIndex((track) => track.videoId === videoId);
        if (found >= 0) targetIndex = found;
      }
      const track = state.queue[targetIndex];
      if (!track) return;
      startAnnounced = false;
      update({
        index: targetIndex,
        currentTrack: track,
        currentTime: 0,
        duration: track.durationSeconds ?? state.duration,
      });
      if (state.isPlaying) {
        startAnnounced = true;
        onTrackStart?.(track);
        startPolling();
      }
    },

    /** Native owns the queue now; adopt its version (radio songs it added included). */
    syncQueue(tracks: Track[]) {
      if (!tracks.length) return;
      const currentVideoId = state.currentTrack?.videoId;
      let index = state.index;
      if (currentVideoId) {
        const found = tracks.findIndex((track) => track.videoId === currentVideoId);
        if (found >= 0) index = found;
      } else if (index < 0 || index >= tracks.length) {
        index = 0;
      }
      update({
        queue: tracks,
        index,
        currentTrack: tracks[index] ?? state.currentTrack,
        duration:
          index >= 0 && tracks[index]?.durationSeconds
            ? (tracks[index].durationSeconds as number)
            : state.duration,
      });
    },

    /** Rebuild state after the app was closed or backgrounded while native kept playing. */
    hydrate(full: NativePlaybackState) {
      if (!full || !full.tracks?.length) return;
      const index = Math.min(Math.max(0, full.index), full.tracks.length - 1);
      const track = full.tracks[index];
      const sameTrack = state.currentTrack?.videoId === track.videoId;
      const duration =
        full.durationMs > 0 ? full.durationMs / 1000 : (track.durationSeconds ?? state.duration);
      queueVersion += 1;
      unshuffledQueue = null;
      skips = 0;
      update({
        queue: full.tracks,
        index,
        currentTrack: track,
        isPlaying: full.isPlaying,
        currentTime: Math.max(0, full.positionMs) / 1000,
        duration,
        repeat: full.repeat ?? state.repeat,
      });
      if (full.isPlaying) {
        startPolling();
        if (!sameTrack) {
          startAnnounced = true;
          onTrackStart?.(track);
        }
      } else {
        stopPolling();
      }
    },
  };
}
