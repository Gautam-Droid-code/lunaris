import { NextResponse, type NextRequest } from "next/server";
import { createSupabase } from "@/lib/supabase/server";
import { safeNext } from "@/lib/safe-next";

/**
 * Where email + OAuth links land: turns the code into a session, then sends the
 * visitor on to a validated same-site path (sign-up -> /library, password reset
 * -> /reset-password, Google -> wherever they were headed).
 */
export async function GET(request: NextRequest) {
  const { origin, searchParams } = request.nextUrl;
  const code = searchParams.get("code");
  const next = safeNext(searchParams.get("next"));

  // Google sign-in from the Android app ends here in Chrome. Chrome doesn't hold the
  // sign-in's verifier cookie (the app's WebView does), so pass the code back to the app,
  // which loads this route again inside the WebView to finish signing in.
  if (searchParams.get("native") === "1") {
    const back = new URLSearchParams({ next });
    if (code) back.set("code", code);
    else back.set("error_description", searchParams.get("error_description") ?? "failed");
    return returnToApp(back);
  }

  if (code) {
    const supabase = await createSupabase();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) return NextResponse.redirect(`${origin}${next}`);
  }
  return NextResponse.redirect(`${origin}/login?confirm=failed`);
}

const APP_PACKAGE = "com.lunaris.app";

/** A tiny page that opens the Android app, with a button in case Chrome needs a tap. */
function returnToApp(params: URLSearchParams) {
  const query = params.toString();
  const intentUrl =
    `intent://auth/callback?${query}#Intent;scheme=${APP_PACKAGE};package=${APP_PACKAGE};end`;
  const href = intentUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Back to Lunaris</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1b1b21;color:#ececf2;font:16px system-ui,sans-serif;text-align:center}
a{display:inline-block;margin-top:16px;padding:14px 24px;border-radius:14px;background:#6d7cff;color:#fff;text-decoration:none;font-weight:600}</style>
</head><body><main><p>Signed in with Google.</p><a id="go" href="${href}">Open Lunaris</a></main>
<script>location.href=document.getElementById("go").href</script></body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
