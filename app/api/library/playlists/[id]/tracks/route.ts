import { NextResponse, type NextRequest } from "next/server";
import { asUser, badRequest } from "@/lib/library-api";
import { parseSavedTrack } from "@/lib/library";

export function POST(
  request: NextRequest,
  { params }: RouteContext<"/api/library/playlists/[id]/tracks">,
) {
  return asUser(request, async (supabase) => {
    const { id } = await params;
    const track = parseSavedTrack(await request.json());
    if (!track) return badRequest();

    const { data, error } = await supabase
      .from("playlist_tracks")
      .select("video_id, position")
      .eq("playlist_id", id)
      .order("position", { ascending: false });
    if (error) throw error;
    if (data.some((row) => row.video_id === track.video_id)) {
      return NextResponse.json({ added: false });
    }

    const { error: insertError } = await supabase
      .from("playlist_tracks")
      .insert({ ...track, playlist_id: id, position: (data[0]?.position ?? -1) + 1 });
    if (insertError) throw insertError;
    return NextResponse.json({ added: true });
  });
}

/** Removes one song from a playlist. */
export function DELETE(
  request: NextRequest,
  { params }: RouteContext<"/api/library/playlists/[id]/tracks">,
) {
  return asUser(request, async (supabase) => {
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { videoId?: unknown } | null;
    const videoId = body?.videoId;
    if (typeof videoId !== "string" || !/^[\w-]{1,64}$/.test(videoId)) return badRequest();

    const { error } = await supabase
      .from("playlist_tracks")
      .delete()
      .eq("playlist_id", id)
      .eq("video_id", videoId);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  });
}
