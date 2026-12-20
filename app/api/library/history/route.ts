import { NextResponse, type NextRequest } from "next/server";
import { asUser, badRequest } from "@/lib/library-api";
import { parseSavedTrack, toTrack, type SavedTrack } from "@/lib/library";

export function POST(request: NextRequest) {
  return asUser(request, async (supabase, user) => {
    const track = parseSavedTrack(await request.json());
    if (!track) return badRequest();

    const { error } = await supabase.from("play_history").insert({ ...track, user_id: user.id });
    if (error) throw error;
    return NextResponse.json({ ok: true });
  });
}

const RECENT_LIMIT = 12;

/** The signed-in user's most recent distinct plays, newest first. */
export function GET(request: NextRequest) {
  return asUser(request, async (supabase) => {
    const { data, error } = await supabase
      .from("play_history")
      .select("video_id, title, artists, thumbnail")
      .order("played_at", { ascending: false })
      .limit(80);
    if (error) throw error;

    const seen = new Set<string>();
    const recent: SavedTrack[] = [];
    for (const row of data as SavedTrack[]) {
      if (seen.has(row.video_id)) continue;
      seen.add(row.video_id);
      recent.push(row);
      if (recent.length === RECENT_LIMIT) break;
    }
    return NextResponse.json(recent.map(toTrack));
  });
}
