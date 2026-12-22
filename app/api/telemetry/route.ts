import { NextResponse } from "next/server";
import { createSupabase } from "@/lib/supabase/server";

const KINDS = new Set([
  "stream_error",
  "skipped",
  "gave_up",
  "no_stream_found",
  "used_other_upload",
  "queue_ran_out",
]);

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

/**
 * The Android app reports playback problems here (see AudioPlaybackService.report). They are
 * logged and saved to the playback_events table, so problems show up without anyone reporting them.
 */
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  const kind = text(body.kind, 40);
  if (!kind || !KINDS.has(kind)) return NextResponse.json({ ok: false }, { status: 400 });

  const event = {
    kind,
    video_id: text(body.videoId, 20),
    title: text(body.title, 300),
    detail: text(body.detail, 500),
    app_version: text(body.appVersion, 20),
    platform: text(body.platform, 20),
  };
  console.warn("[playback]", JSON.stringify(event));

  try {
    const supabase = await createSupabase();
    const { error } = await supabase.from("playback_events").insert(event);
    if (error) console.warn("[playback] not saved:", error.message);
  } catch (error) {
    console.warn("[playback] not saved:", String(error));
  }
  return NextResponse.json({ ok: true });
}
