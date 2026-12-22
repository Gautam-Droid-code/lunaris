import { describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/music";
import { createPlayer, type PlayerBackend, type QueueSnapshot } from "@/lib/player-engine";

const PLAYING = 1;
const ENDED = 0;
const BUFFERING = 3;

function track(id: string): Track {
  return {
    id,
    videoId: id.padEnd(11, "x"),
    title: `Song ${id}`,
    artists: [{ id: null, name: "Artist" }],
    album: null,
    duration: "3:20",
    durationSeconds: 200,
    thumbnails: [],
    isExplicit: false,
  };
}

function setup({ native = false, radio = [] as Track[] } = {}) {
  const loads: string[] = [];
  const snapshots: QueueSnapshot[] = [];
  const backend: PlayerBackend = {
    load: (videoId) => loads.push(videoId),
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    time: () => 0,
    duration: () => 0,
    ...(native ? { syncQueue: (s: QueueSnapshot) => snapshots.push(s) } : {}),
  };
  const player = createPlayer(async () => radio);
  player.connect(backend);
  const lastSnapshot = () => snapshots[snapshots.length - 1];
  return { player, loads, snapshots, lastSnapshot };
}

const queue = [track("a"), track("b"), track("c"), track("d")];

describe("player engine", () => {
  it("plays the next song when one ends", async () => {
    const { player, loads } = setup();
    player.playTrack(queue[0], queue);
    player.handleState(PLAYING);
    player.handleState(ENDED);
    await Promise.resolve();
    expect(loads).toEqual([queue[0].videoId, queue[1].videoId]);
    expect(player.getState().index).toBe(1);
  });

  it("shows the loading ring until the song plays", () => {
    const { player } = setup();
    player.playTrack(queue[0], queue);
    expect(player.getState().isLoading).toBe(true);
    player.handleState(BUFFERING);
    expect(player.getState().isLoading).toBe(true);
    player.handleState(PLAYING);
    expect(player.getState().isLoading).toBe(false);
    expect(player.getState().isPlaying).toBe(true);
  });

  it("stops skipping after five songs in a row fail", () => {
    const { player } = setup();
    player.playTrack(queue[0], [...queue, track("e"), track("f"), track("g")]);
    for (let i = 0; i < 5; i++) player.handleError();
    expect(player.getState().isPlaying).toBe(false);
    expect(player.getState().notice).toBe("These songs can't play here");
  });

  it("sends the queue to a native backend", () => {
    const { player, lastSnapshot } = setup({ native: true });
    player.playTrack(queue[1], queue);
    expect(lastSnapshot().index).toBe(1);
    expect(lastSnapshot().tracks.map((t) => t.videoId)).toEqual(queue.map((t) => t.videoId));
    expect(lastSnapshot().autoAdvance).toBe(true);
  });

  it("follows the phone when it moves to the next song by itself", () => {
    const { player, loads, lastSnapshot } = setup({ native: true });
    player.playTrack(queue[0], queue);
    const version = lastSnapshot().version;
    player.nativeTrackChanged(1, queue[1].videoId, version);
    expect(player.getState().currentTrack?.videoId).toBe(queue[1].videoId);
    expect(player.getState().index).toBe(1);
    // The phone already loaded it; the web app must not load it again.
    expect(loads).toEqual([queue[0].videoId]);
    // Following the phone doesn't start a new version.
    expect(lastSnapshot().version).toBe(version);
  });

  it("ignores late news from the phone after the user picked another song", () => {
    const { player, lastSnapshot } = setup({ native: true });
    player.playTrack(queue[0], queue);
    const oldVersion = lastSnapshot().version;
    player.jumpTo(3);
    expect(lastSnapshot().version).toBeGreaterThan(oldVersion);
    player.nativeTrackChanged(1, queue[1].videoId, oldVersion);
    expect(player.getState().currentTrack?.videoId).toBe(queue[3].videoId);
  });

  it("adds songs the phone fetched, without duplicates", () => {
    const { player, lastSnapshot } = setup({ native: true });
    player.playTrack(queue[0], queue);
    const version = lastSnapshot().version;
    player.nativeQueueExtended([queue[2], track("e"), track("e")]);
    expect(player.getState().queue.map((t) => t.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(lastSnapshot().version).toBe(version);
  });

  it("tells the phone not to advance while following a group session", () => {
    const { player, lastSnapshot } = setup({ native: true });
    player.setFollowMode(true);
    player.remoteLoad(queue[0]);
    expect(lastSnapshot().autoAdvance).toBe(false);
  });

  it("passes the sleep timer to the phone and pauses at the song's end", () => {
    const { player, loads, lastSnapshot } = setup({ native: true });
    player.playTrack(queue[0], queue);
    player.setStopAfterCurrent(true);
    expect(lastSnapshot().stopAfterCurrent).toBe(true);
    player.handleState(PLAYING);
    player.handleState(ENDED);
    expect(loads).toEqual([queue[0].videoId]);
    expect(player.getState().isPlaying).toBe(false);
  });

  it("fetches more songs when the queue runs out", async () => {
    const more = [track("x"), track("y")];
    const { player, loads } = setup({ radio: more });
    player.playTrack(queue[3], queue);
    player.handleState(PLAYING);
    player.handleState(ENDED);
    await new Promise((r) => setTimeout(r, 0));
    expect(loads.at(-1)).toBe(more[0].videoId);
  });
});
