import { NextResponse, type NextRequest } from "next/server";
import { asUser, badRequest } from "@/lib/library-api";
import { toTrack, type SavedTrack } from "@/lib/library";

export function GET(request: NextRequest, { params }: RouteContext<"/api/library/playlists/[id]">) {
  return asUser(request, async (supabase) => {
    const { id } = await params;
    const { data: playlist } = await supabase
      .from("playlists")
      .select("id, name")
      .eq("id", id)
      .maybeSingle();
    if (!playlist) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const { data, error } = await supabase
      .from("playlist_tracks")
      .select("video_id, title, artists, thumbnail")
      .eq("playlist_id", id)
      .order("position");
    if (error) throw error;
    return NextResponse.json({ ...playlist, tracks: (data as SavedTrack[]).map(toTrack) });
  });
}

/** Renames a playlist. */
export function PATCH(request: NextRequest, { params }: RouteContext<"/api/library/playlists/[id]">) {
  return asUser(request, async (supabase) => {
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) return badRequest();

    const { data, error } = await supabase
      .from("playlists")
      .update({ name })
      .eq("id", id)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  });
}

/** Deletes a playlist. Its songs go with it (ON DELETE CASCADE). */
export function DELETE(request: NextRequest, { params }: RouteContext<"/api/library/playlists/[id]">) {
  return asUser(request, async (supabase) => {
    const { id } = await params;
    const { data, error } = await supabase
      .from("playlists")
      .delete()
      .eq("id", id)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  });
}
