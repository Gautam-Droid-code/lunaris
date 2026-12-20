package com.lunaris.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;
import com.lunaris.app.audio.CapacitorAudioPlayerPlugin;

public class MainActivity extends BridgeActivity {
    /** Google sign-in finishes in Chrome and comes back to the app on this scheme. */
    private static final String AUTH_SCHEME = "com.lunaris.app";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CapacitorAudioPlayerPlugin.class);
        super.onCreate(savedInstanceState);

        // The phone's back button / gesture goes back inside the app, like the app's own back
        // button. On the first page it sends the app to the background instead of closing it,
        // so music keeps playing and the app reopens where it was.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = bridge != null ? bridge.getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleAuthRedirect(intent);
    }

    @Override
    public void onStart() {
        super.onStart();
        // Cold start from the sign-in link: the intent arrives with the launch, not onNewIntent.
        handleAuthRedirect(getIntent());
    }

    /**
     * com.lunaris.app://auth/callback?code=...&next=... -> load the site's /auth/callback in the
     * app's WebView. The code must be exchanged here, not in Chrome, because the sign-in was
     * started in the WebView and only the WebView holds its verifier cookie.
     */
    private void handleAuthRedirect(Intent intent) {
        if (intent == null || bridge == null) return;
        Uri data = intent.getData();
        if (data == null || !AUTH_SCHEME.equals(data.getScheme()) || !"auth".equals(data.getHost())) {
            return;
        }
        // Handle each link once (onStart runs again every time the app comes back).
        intent.setData(null);

        String code = data.getQueryParameter("code");
        String next = data.getQueryParameter("next");
        String server = bridge.getServerUrl();
        if (server == null || server.isEmpty()) return;
        Uri.Builder target = Uri.parse(server).buildUpon().path("/auth/callback").clearQuery();
        if (code != null) target.appendQueryParameter("code", code);
        if (next != null) target.appendQueryParameter("next", next);
        String error = data.getQueryParameter("error_description");
        if (code == null && error != null) {
            target = Uri.parse(server).buildUpon().path("/login").clearQuery()
                    .appendQueryParameter("oauth", "failed");
        }
        bridge.getWebView().loadUrl(target.build().toString());
    }
}
