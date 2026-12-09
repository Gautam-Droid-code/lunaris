"use client";

import {
  createContext,
  use,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { recordPlay } from "@/lib/library-store";
import type { Radio, Track } from "@/lib/music";
import { createPlayer, initialState, type PlayerState } from "@/lib/player-engine";
import { createAudioBackend } from "@/lib/audio-backend";
import { connectMediaSession } from "@/lib/media-session";
import {
  createNativeAudioBackend,
  getNativePlayerState,
  setNativeAudioMetadata,
} from "@/lib/native-audio-backend";
import { createYouTubePlayer } from "@/lib/youtube";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";

async function fetchRadio(videoId: string): Promise<Track[]> {
  const response = await fetch(`/api/radio/${encodeURIComponent(videoId)}`);
  if (!response.ok) throw new Error("Radio request failed");
  const radio: Radio | null = await response.json();
  return radio?.tracks ?? [];
}

// Lives outside React so playback survives every navigation and remount.
export const player = createPlayer(fetchRadio, recordPlay);

type PlayerActions = Pick<
  typeof player,
  | "playTrack"
  | "togglePlay"
  | "next"
  | "prev"
  | "seek"
  | "setVolume"
  | "toggleShuffle"
  | "toggleRepeat"
  | "jumpTo"
  | "removeFromQueue"
  | "reorderQueue"
  | "clearQueue"
  | "setFollowMode"
  | "remoteLoad"
  | "remotePlay"
  | "remotePause"
  | "remoteSeek"
>;

const actions: PlayerActions = {
  playTrack: player.playTrack,
  togglePlay: player.togglePlay,
  next: player.next,
  prev: player.prev,
  seek: player.seek,
  setVolume: player.setVolume,
  toggleShuffle: player.toggleShuffle,
  toggleRepeat: player.toggleRepeat,
  setFollowMode: player.setFollowMode,
  remoteLoad: player.remoteLoad,
  remotePlay: player.remotePlay,
  remotePause: player.remotePause,
  remoteSeek: player.remoteSeek,
  jumpTo: player.jumpTo,
  removeFromQueue: player.removeFromQueue,
  reorderQueue: player.reorderQueue,
  clearQueue: player.clearQueue,
};

const PlayerContext = createContext<(PlayerState & PlayerActions) | null>(null);

export function usePlayer() {
  const value = use(PlayerContext);
  if (!value) throw new Error("usePlayer must be used inside PlayerProvider");
  return value;
}

// The newest mounted slot is where the player currently sits.
const slots: HTMLElement[] = [];
let playerCreated = false;

const noSubscribe = () => () => {};

// The iframe keeps one layout size and is scaled onto each slot, so YouTube never sees a
// resize while playing. Keep this 16:9, like the slots.
const PLAYER_WIDTH = 480;
const PLAYER_HEIGHT = 270;

/** The one fixed container holding the YouTube iframe. It never moves in the DOM. */
function PlayerHost({ visible }: { visible: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    if (!playerCreated) {
      playerCreated = true;
      const isNative = Capacitor.isNativePlatform();
      const useAudio = process.env.NEXT_PUBLIC_AUDIO_BACKEND === "audio";
      if (isNative) {
        createNativeAudioBackend(host, {
          onReady: player.connect,
          onState: player.handleState,
          onError: player.handleError,
          onLoadFailure: player.handleLoadFailure,
          onTrack: (index, videoId) => player.syncTrack(index, videoId),
          onQueue: (tracks) => player.syncQueue(tracks),
        });
      } else if (useAudio) {
        createAudioBackend(host, {
          onReady: player.connect,
          onState: player.handleState,
          onError: player.handleError,
          onLoadFailure: player.handleLoadFailure,
        });
      } else {
        // YouTube swaps this element for its iframe, so it has to stay out of React's tree.
        const target = host.appendChild(document.createElement("div"));
        createYouTubePlayer(target, {
          onReady: player.connect,
          onState: player.handleState,
          onError: player.handleError,
          onLoadFailure: player.handleLoadFailure,
        });
      }
    }

    let frame = requestAnimationFrame(function follow() {
      const slot = slots.at(-1);
      const box = slot?.getBoundingClientRect();
      if (slot && box?.width && box.height) {
        const scaleX = box.width / PLAYER_WIDTH;
        const scaleY = box.height / PLAYER_HEIGHT;
        host.style.transform = `translate(${box.left}px, ${box.top}px) scale(${scaleX}, ${scaleY})`;
        const radius = parseFloat(getComputedStyle(slot).borderRadius) || 0;
        host.style.borderRadius = `${radius / scaleX}px / ${radius / scaleY}px`;
        // In the mini bar, taps fall through to the link that opens Now Playing.
        host.style.pointerEvents = slot.dataset.interactive ? "auto" : "none";
      }
      frame = requestAnimationFrame(follow);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div
      ref={hostRef}
      data-player-host
      className="fixed left-0 top-0 z-20 origin-top-left overflow-hidden"
      style={{
        width: PLAYER_WIDTH,
        height: PLAYER_HEIGHT,
        visibility: visible ? "visible" : "hidden",
      }}
    />
  );
}

/** Marks a spot on the page for the player to sit over. */
export function PlayerSlot({
  className,
  interactive = false,
  children,
}: {
  className: string;
  interactive?: boolean;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = ref.current;
    if (!slot) return;
    slots.push(slot);
    return () => {
      slots.splice(slots.indexOf(slot), 1);
    };
  }, []);

  return (
    <div ref={ref} data-interactive={interactive || undefined} className={className}>
      {children}
    </div>
  );
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const state = useSyncExternalStore(player.subscribe, player.getState, () => initialState);
  const isClient = useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
  useEffect(() => {
    if (Capacitor.isNativePlatform()) return;
    return connectMediaSession(player);
  }, []);

  // Native playback keeps running while the app is gone. Re-read its state on launch and on
  // every resume, and turn Android's back button into "send app to background".
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let disposed = false;
    const handles: Array<{ remove: () => Promise<void> }> = [];

    const sync = () => {
      void getNativePlayerState().then((native) => {
        if (native) player.hydrate(native);
      });
    };
    sync();

    void App.addListener("appStateChange", ({ isActive }) => {
      if (isActive) sync();
    }).then((handle) => {
      if (disposed) void handle.remove();
      else handles.push(handle);
    });

    void App.addListener("backButton", () => {
      void App.minimizeApp();
    }).then((handle) => {
      if (disposed) void handle.remove();
      else handles.push(handle);
    });

    return () => {
      disposed = true;
      handles.forEach((handle) => void handle.remove());
    };
  }, []);

  useEffect(() => {
    setNativeAudioMetadata({
      title: state.currentTrack?.title ?? undefined,
      artist:
        state.currentTrack?.artists
          ?.map((a) => a.name)
          .filter(Boolean)
          .join(", ") || undefined,
      album: state.currentTrack?.album?.name ?? undefined,
      artworkUrl: state.currentTrack?.thumbnails?.length
        ? state.currentTrack.thumbnails[state.currentTrack.thumbnails.length - 1].url
        : undefined,
    });
  }, [state.currentTrack]);

  const value = useMemo(() => ({ ...state, ...actions }), [state]);

  return (
    <PlayerContext value={value}>
      {children}
      {isClient &&
        createPortal(<PlayerHost visible={state.currentTrack !== null} />, document.body)}
    </PlayerContext>
  );
}
