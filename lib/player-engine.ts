import type { Track } from "@/lib/music";

export type Repeat = "off" | "all" | "one";

export type PlayerState = {
  currentTrack: Track | null;
  queue: Track[];
  index: number;
  isPlaying: boolean;
  /** A song is being fetched or buffered: the play button shows a loading ring. */
  isLoading: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  shuffle: boolean;
  repeat: Repeat;
  notice: string | null;
  followMode: boolean;
  /** Sleep timer: pause when the current song ends. */
  stopAfterCurrent: boolean;
};

/** The parts of a video player the engine needs. YouTube implements this in the browser. */
export type PlayerBackend = {
  /** `track` carries the song's details so the phone's lock screen shows the right song. */
  load(videoId: string, track?: Track): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  time(): number;
  duration(): number;
  /**
   * Backends that can play the next song by themselves (the Android app) get the queue on
   * every change. They keep playing through it while the web page is asleep, and report back
   * through the native* methods below.
   */
  syncQueue?(snapshot: QueueSnapshot): void;
};

export type QueueSnapshot = {
  tracks: Track[];
  index: number;
  repeat: Repeat;
  /** False while following someone in a group session: the leader picks the songs. */
  autoAdvance: boolean;
  stopAfterCurrent: boolean;
  /** Changes whenever the app jumps to a song, so late news from the phone is ignored. */
  version: number;
};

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

export const initialState: PlayerState = {
  currentTrack: null,
  queue: [],
  index: -1,
  isPlaying: false,
  isLoading: false,
  currentTime: 0,
  duration: 0,
  volume: 100,
  shuffle: false,
  repeat: "off",
  notice: null,
  followMode: false,
  stopAfterCurrent: false,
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
  let pendingTrack: Track | null = null;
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

  // Queue syncing with a backend that advances by itself (see PlayerBackend.syncQueue).
  let syncVersion = 0;
  let quietSync = false;
  let synced: PlayerState | null = null;

  function syncBackend(force = false) {
    if (!backend?.syncQueue) return;
    const last = synced;
    const changed =
      force ||
      !last ||
      last.queue !== state.queue ||
      last.index !== state.index ||
      last.repeat !== state.repeat ||
      last.stopAfterCurrent !== state.stopAfterCurrent ||
      last.followMode !== state.followMode;
    if (!changed) return;
    // A jump to another song (not songs being appended, not news from the phone) starts a new
    // version, so the phone's report of an older auto-advance can't undo the jump.
    if (!quietSync && (!last || last.index !== state.index || last.currentTrack !== state.currentTrack)) {
      syncVersion += 1;
    }
    synced = state;
    backend.syncQueue({
      tracks: state.queue,
      index: state.index,
      repeat: state.repeat,
      autoAdvance: !state.followMode,
      stopAfterCurrent: state.stopAfterCurrent,
      version: syncVersion,
    });
  }

  function update(patch: Partial<PlayerState>) {
    state = { ...state, ...patch };
    syncBackend();
    listeners.forEach((listener) => listener());
  }

  /** Applies a change without starting a new sync version (appends, news from the phone). */
  function quietly(fn: () => void) {
    quietSync = true;
    try {
      fn();
    } finally {
      quietSync = false;
    }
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

  function extend(force = false): Promise<void> {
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
        quietly(() => update({ queue: [...state.queue, ...fresh] }));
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
    if (state.repeat !== "all" && state.index >= state.queue.length - 2) void extend();
  }

  function start(index: number) {
    const track = state.queue[index];
    startAnnounced = false;
    update({
      currentTrack: track,
      index,
      isLoading: true,
      currentTime: 0,
      duration: track.durationSeconds ?? 0,
    });
    if (backend) backend.load(track.videoId, track);
    else pendingTrack = track;
    extendIfNearEnd();
  }

  async function advance() {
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
    if (state.stopAfterCurrent) {
      update({ stopAfterCurrent: false, isPlaying: false });
      showNotice("Sleep timer: paused");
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

  const api = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,

    connect(player: PlayerBackend) {
      backend = player;
      syncBackend(true);
      player.setVolume(state.volume);
      if (pendingTrack) player.load(pendingTrack.videoId, pendingTrack);
      pendingTrack = null;
    },

    handleState(code: number) {
      if (code === BUFFERING) {
        if (!state.isLoading) update({ isLoading: true });
        return;
      }
      const isPlaying = code === PLAYING;
      if (state.isPlaying !== isPlaying || state.isLoading) update({ isPlaying, isLoading: false });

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
      skips += 1;
      if (skips >= MAX_SKIPS_IN_A_ROW) {
        skips = 0;
        stopPolling();
        update({ isPlaying: false, isLoading: false });
        showNotice("These songs can't play here");
        return;
      }
      showNotice(`Skipped “${state.currentTrack?.title ?? "that song"}”, it can't play here`);
      void advance();
    },

    /** The phone moved to another queued song by itself (screen off, notification buttons). */
    nativeTrackChanged(index: number, videoId: string, version: number, resync = false) {
      if (version !== syncVersion) return;
      if (state.currentTrack?.videoId === videoId && state.index === index) return;
      let at = state.queue[index]?.videoId === videoId ? index : -1;
      if (at < 0) at = state.queue.findIndex((track) => track.videoId === videoId);
      if (at < 0) return;
      const track = state.queue[at];
      startAnnounced = false;
      quietly(() =>
        update({
          currentTrack: track,
          index: at,
          isLoading: !resync,
          currentTime: 0,
          duration: track.durationSeconds ?? 0,
        }),
      );
      extendIfNearEnd();
    },

    /** The phone fetched more songs for the queue by itself. */
    nativeQueueExtended(tracks: Track[]) {
      const seen = new Set(state.queue.map((track) => track.videoId));
      const fresh = tracks.filter((track) => {
        if (!track?.videoId || seen.has(track.videoId)) return false;
        seen.add(track.videoId);
        return true;
      });
      if (fresh.length === 0) return;
      unshuffledQueue?.push(...fresh);
      quietly(() => update({ queue: [...state.queue, ...fresh] }));
    },

    /** The phone skipped a song that couldn't play, and moved on by itself. */
    nativeSkipped(title: string) {
      showNotice(`Skipped “${title || "that song"}”, it can't play here`);
    },

    /** The phone stopped after too many songs in a row couldn't play. */
    nativeGaveUp() {
      stopPolling();
      update({ isPlaying: false, isLoading: false });
      showNotice("These songs can't play here");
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
        extendIfNearEnd();
        if (!state.isPlaying) backend?.play();
        return;
      }
      update({ queue: list });
      start(index);
    },

    /** Pauses if playing. Used by the sleep timer. */
    pause() {
      if (state.isPlaying) backend?.pause();
    },

    setStopAfterCurrent(on: boolean) {
      update({ stopAfterCurrent: on });
    },

    /** Puts a song right after the current one. */
    playNext(track: Track) {
      if (state.followMode) return;
      if (!state.currentTrack) return api.playTrack(track);
      const queue = state.queue.filter(
        (item, i) => i === state.index || item.videoId !== track.videoId,
      );
      const index = queue.indexOf(state.currentTrack);
      queue.splice(index + 1, 0, track);
      unshuffledQueue = null;
      update({ queue, index });
      showNotice(`“${track.title ?? "Song"}” plays next`);
    },

    /** Adds a song to the end of the queue. */
    addToQueue(track: Track) {
      if (state.followMode) return;
      if (!state.currentTrack) return api.playTrack(track);
      if (state.queue.some((item) => item.videoId === track.videoId)) {
        showNotice("Already in your queue");
        return;
      }
      unshuffledQueue?.push(track);
      update({ queue: [...state.queue, track] });
      showNotice(`Added “${track.title ?? "song"}” to the queue`);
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
      if (shuffle) {
        unshuffledQueue = [...queue];
        const played = queue.slice(0, index + 1);
        update({ shuffle, queue: [...played, ...shuffled(queue.slice(index + 1))] });
      } else if (unshuffledQueue) {
        const restored = unshuffledQueue;
        unshuffledQueue = null;
        update({
          shuffle,
          queue: restored,
          index: state.currentTrack ? restored.indexOf(state.currentTrack) : index,
        });
      } else {
        update({ shuffle });
      }
    },

    toggleRepeat() {
      const next = (REPEAT_ORDER.indexOf(state.repeat) + 1) % REPEAT_ORDER.length;
      update({ repeat: REPEAT_ORDER[next] });
      if (state.currentTrack) extendIfNearEnd();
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
      update({ queue: [track], index: 0, currentTrack: track, isLoading: true, currentTime: 0, duration: track.durationSeconds ?? 0 });
      if (backend) backend.load(track.videoId, track);
      else pendingTrack = track;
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
        start(newIndex);
      } else {
        const newIndex = index < state.index ? state.index - 1 : state.index;
        update({ queue: newQueue, index: newIndex, currentTrack: state.currentTrack });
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
    },
  };
  return api;
}
