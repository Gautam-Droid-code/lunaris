"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { EditIcon, TrashIcon } from "@/components/icons";
import { tap } from "@/lib/haptics";
import { deletePlaylist, renamePlaylist } from "@/lib/library-store";

type Mode = "rename" | "delete" | null;

/** Rename and delete for one of the user's own playlists. */
export function PlaylistActions({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>(null);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (mode && !dialog?.open) dialog?.showModal();
    if (!mode && dialog?.open) dialog.close();
  }, [mode]);

  function open(next: Mode) {
    tap();
    setDraft(name);
    setMode(next);
  }

  async function confirmDelete() {
    setBusy(true);
    const ok = await deletePlaylist(id);
    setBusy(false);
    setMode(null);
    if (ok) router.replace("/library");
  }

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!draft.trim()) return;
    setBusy(true);
    const ok = await renamePlaylist(id, draft);
    setBusy(false);
    if (ok) {
      setMode(null);
      router.refresh();
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => open("rename")}
        aria-label="Rename playlist"
        title="Rename playlist"
        className="nm-nav-button nm-raised-sm grid size-11 place-items-center"
      >
        <EditIcon className="size-5" />
      </button>
      <button
        type="button"
        onClick={() => open("delete")}
        aria-label="Delete playlist"
        title="Delete playlist"
        className="nm-nav-button nm-raised-sm grid size-11 place-items-center"
      >
        <TrashIcon className="size-5 nm-danger" />
      </button>

      <dialog
        ref={dialogRef}
        onClose={() => setMode(null)}
        onClick={(event) => {
          if (event.target === dialogRef.current && !busy) setMode(null);
        }}
        className="nm-sheet nm-raised m-auto w-[calc(100%-2rem)] max-w-sm p-5"
        style={{ borderRadius: 28 }}
      >
        {mode === "delete" && (
          <div className="flex flex-col gap-4">
            <div>
              <h2 className="text-lg font-semibold nm-strong">Delete “{name}”?</h2>
              <p className="mt-1 text-sm nm-muted">
                The playlist and its song list will be removed. Your liked songs stay.
              </p>
            </div>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setMode(null)}
                disabled={busy}
                autoFocus
                className="nm-card nm-raised-sm min-h-11 rounded-2xl px-5 text-sm font-medium nm-strong"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDelete}
                disabled={busy}
                className="nm-card nm-raised-sm min-h-11 rounded-2xl px-5 text-sm font-semibold nm-danger disabled:opacity-60"
              >
                {busy ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        )}
        {mode === "rename" && (
          <form onSubmit={submitRename} className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold nm-strong">Rename playlist</h2>
            <span className="nm-field flex min-h-12 items-center px-4">
              <input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label="Playlist name"
                maxLength={100}
                autoFocus
                className="nm-search-input"
              />
            </span>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setMode(null)}
                disabled={busy}
                className="nm-card nm-raised-sm min-h-11 rounded-2xl px-5 text-sm font-medium nm-strong"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || !draft.trim()}
                className="nm-card nm-raised-sm min-h-11 rounded-2xl px-5 text-sm font-semibold nm-accent disabled:opacity-60"
              >
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
