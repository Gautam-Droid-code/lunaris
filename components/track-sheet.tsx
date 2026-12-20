"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Cover } from "@/components/cover";
import { usePlayer } from "@/components/player-provider";
import { tap } from "@/lib/haptics";
import {
  addToPlaylist,
  closeTrackMenu,
  createPlaylist,
  loginHref,
  removeFromPlaylist,
  setLiked,
  useLibrary,
} from "@/lib/library-store";
import {
  CloseIcon,
  GroupIcon,
  HeartIcon,
  MusicIcon,
  NextIcon,
  PlusIcon,
  QueueIcon,
  UserIcon,
} from "@/components/icons";
import { artistNames } from "@/lib/format";
import { artUrl } from "@/lib/format";
import { useCurrentRoom } from "@/lib/room-store";
import type { PlaylistInfo } from "@/lib/library";
import type { Track } from "@/lib/music";

const sheetButton =
  "nm-sheet-item flex min-h-12 w-full items-center gap-3 rounded-2xl px-4 py-2 text-left";

/** Queue and navigation actions. These work without an account. */
function PlayActions({ track }: { track: Track }) {
  const { playNext, addToQueue, followMode } = usePlayer();
  const artist = track.artists.find((item) => item.id);
  const album = track.album?.id ? track.album : null;

  function run(action: (track: Track) => void) {
    tap();
    closeTrackMenu();
    action(track);
  }

  return (
    <>
      {!followMode && (
        <>
          <button type="button" onClick={() => run(playNext)} className={sheetButton}>
            <NextIcon className="size-5 shrink-0 nm-accent" />
            Play next
          </button>
          <button type="button" onClick={() => run(addToQueue)} className={sheetButton}>
            <QueueIcon className="size-5 shrink-0 nm-accent" />
            Add to queue
          </button>
        </>
      )}
      {artist?.id && (
        <Link href={`/artist/${artist.id}`} onClick={closeTrackMenu} className={sheetButton}>
          <UserIcon className="size-5 shrink-0 nm-accent" />
          <span className="truncate">Go to {artist.name ?? "artist"}</span>
        </Link>
      )}
      {album?.id && (
        <Link href={`/album/${album.id}`} onClick={closeTrackMenu} className={sheetButton}>
          <MusicIcon className="size-5 shrink-0 nm-accent" />
          <span className="truncate">Go to album</span>
        </Link>
      )}
    </>
  );
}

function SavedActions({ track, playlistId }: { track: Track; playlistId: string | null }) {
  const { likedIds, playlists } = useLibrary();
  const { room: currentRoom } = useCurrentRoom();
  const [name, setName] = useState("");
  const liked = likedIds.has(track.videoId);
  const fromPlaylist = playlistId ? playlists.find((item) => item.id === playlistId) : null;

  async function addToGroupRoom() {
    if (!currentRoom) return;
    closeTrackMenu();
    try {
      await fetch(`/api/rooms/${currentRoom.id}/playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoId: track.videoId,
          title: track.title ?? "Untitled",
          artists: track.artists,
          thumbnail: artUrl(track.thumbnails, 320),
        }),
      });
    } catch {
      // ignore
    }
  }

  function add(playlist: PlaylistInfo) {
    tap();
    closeTrackMenu();
    void addToPlaylist(playlist, track);
  }

  function remove() {
    if (!playlistId) return;
    tap();
    closeTrackMenu();
    void removeFromPlaylist(playlistId, track);
  }

  async function createAndAdd(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    closeTrackMenu();
    const playlist = await createPlaylist(trimmed);
    if (playlist) await addToPlaylist(playlist, track);
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          tap();
          void setLiked([track], !liked);
        }}
        aria-pressed={liked}
        className={sheetButton}
      >
        <HeartIcon filled={liked} className={`size-5 shrink-0 ${liked ? "nm-accent" : ""}`} />
        {liked ? "Liked" : "Like"}
      </button>

      {fromPlaylist && (
        <button type="button" onClick={remove} className={sheetButton}>
          <CloseIcon className="size-5 shrink-0 nm-danger" />
          <span className="truncate">Remove from {fromPlaylist.name}</span>
        </button>
      )}

      {currentRoom && (
        <button type="button" onClick={addToGroupRoom} className={sheetButton}>
          <GroupIcon className="size-5 shrink-0 nm-accent" />
          Add to group room
        </button>
      )}

      <h3 className="nm-eyebrow mt-4 px-4">Add to playlist</h3>
      <ul className="mt-1 max-h-52 overflow-y-auto">
        {playlists
          .filter((playlist) => playlist.id !== playlistId)
          .map((playlist) => (
            <li key={playlist.id}>
              <button type="button" onClick={() => add(playlist)} className={sheetButton}>
                <PlusIcon className="size-5 shrink-0 nm-muted" />
                <span className="truncate">{playlist.name}</span>
              </button>
            </li>
          ))}
      </ul>

      <form onSubmit={createAndAdd} className="mt-2 flex gap-2">
        <span className="nm-field flex min-h-12 min-w-0 flex-1 items-center px-4">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label="New playlist name"
            placeholder="New playlist"
            maxLength={100}
            className="nm-search-input"
          />
        </span>
        <button
          type="submit"
          className="nm-card nm-raised-sm rounded-2xl px-4 py-2 text-sm font-medium nm-strong"
        >
          Create
        </button>
      </form>
    </>
  );
}

/** The one options sheet for tracks, opened from any list or the Now Playing screen. */
export function TrackSheet() {
  const { ready, user, menuTrack, menuPlaylistId, message } = useLibrary();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (menuTrack && !dialog?.open) dialog?.showModal();
    if (!menuTrack && dialog?.open) dialog.close();
  }, [menuTrack]);

  return (
    <>
      <dialog
        ref={dialogRef}
        onClose={closeTrackMenu}
        onClick={(event) => {
          if (event.target === dialogRef.current) closeTrackMenu();
        }}
        className="nm-sheet nm-raised mb-0 mt-auto w-full max-w-md p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] sm:m-auto sm:w-[calc(100%-2rem)]"
      >
        {menuTrack && (
          <div key={menuTrack.videoId}>
            <span aria-hidden="true" className="nm-sheet-handle nm-inset-sm mx-auto mb-3 block sm:hidden" />
            <div className="mb-3 flex items-center gap-3 px-2">
              <span className="nm-thumb nm-inset-sm block shrink-0 p-[2px]">
                <Cover thumbnails={menuTrack.thumbnails} alt="" size={96} className="size-12 rounded-[10px]" />
              </span>
              <div className="min-w-0">
                <h2 className="track-title truncate font-semibold nm-strong">
                  {menuTrack.title ?? "Untitled"}
                </h2>
                <p className="truncate text-sm nm-muted">{artistNames(menuTrack.artists)}</p>
              </div>
            </div>
            <PlayActions track={menuTrack} />
            {user ? (
              <SavedActions track={menuTrack} playlistId={menuPlaylistId} />
            ) : (
              ready && (
                <Link href={loginHref()} onClick={closeTrackMenu} className={sheetButton}>
                  Log in to like songs and build playlists
                </Link>
              )
            )}
          </div>
        )}
      </dialog>
      {message && (
        <p
          role="status"
          className="nm-toast nm-raised fixed inset-x-4 top-[calc(env(safe-area-inset-top)+1rem)] z-30 mx-auto max-w-sm p-3 text-center text-sm"
        >
          {message}
        </p>
      )}
    </>
  );
}
