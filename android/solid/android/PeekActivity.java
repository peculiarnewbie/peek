package dev.peach.core;

import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.util.Log;
import android.view.MotionEvent;
import android.view.ViewGroup;
import android.widget.Toast;
import dev.peek.app.Pixels;
import dev.peek.app.PluginWebView;
import dev.peek.app.QrOverlay;
import dev.peek.app.Routes;
import dev.peek.app.Updates;
import org.json.JSONException;
import org.json.JSONObject;

public final class PeekActivity extends PeachActivity {
    static PeekActivity creating;
    PeachAppNativeSources bridge;
    private String[] pendingRoute;
    private final Configuration own = new Configuration();

    /** The page measures its text in the same units as all the rest, so Android's font size sets the size
     *  of everything, as far as the layout has room: it needs 320 of them across. */
    @Override protected void attachBaseContext(Context base) {
        Configuration now = base.getResources().getConfiguration();
        float room = Math.max(1f, now.smallestScreenWidthDp / 320f);
        own.fontScale = 1f;
        own.densityDpi = Math.round(now.densityDpi * Math.min(now.fontScale, room));
        super.attachBaseContext(base);
        applyOverrideConfiguration(own);
    }

    /** One makes a context of its own for dark mode from this, which would leave the above out. */
    @Override public Context createConfigurationContext(Configuration more) {
        Configuration all = new Configuration(own);
        all.updateFrom(more);
        return super.createConfigurationContext(all);
    }

    @Override protected void onCreate(Bundle state) {
        Intent start = getIntent();
        // One would take a shared text for itself, and Android would hand us the link again another time.
        setIntent(new Intent(Intent.ACTION_MAIN));
        creating = this;
        try {
            super.onCreate(state);
        } finally {
            creating = null;
        }
        // Reopened from the list of recent apps, or started over: the link was already followed.
        if (state == null && (start.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) handleIntent(start);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(new Intent(Intent.ACTION_MAIN));
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        boolean isLink = Intent.ACTION_VIEW.equals(action) || Intent.ACTION_SEND.equals(action);
        String[] parsed = Routes.parseIntent(intent);
        if (parsed != null) {
            if (bridge != null) emitRoute(parsed);
            else pendingRoute = parsed;
        } else if (isLink) {
            Toast.makeText(this, "Use a Peek link with a full Tailscale machine name.", Toast.LENGTH_LONG).show();
        }
    }

    void flushPendingRoute() {
        if (pendingRoute != null && bridge != null) {
            String[] route = pendingRoute;
            pendingRoute = null;
            emitRoute(route);
        }
    }

    private void emitRoute(String[] parsed) {
        try {
            bridge.emit("route", new JSONObject()
                    .put("pathname", parsed[0])
                    .put("search", parsed[1])
                    .put("hash", parsed[2]));
        } catch (JSONException ignored) {}
    }

    /** Insert Pixels behind Peach's RootFrame so Toolbar, Settings, Keyboard, and cursor draw on top. */
    void attachPixelsBehind(Pixels pixels) {
        ViewGroup content = findViewById(android.R.id.content);
        if (content != null && pixels.getParent() == null) {
            content.addView(pixels, 0, new ViewGroup.LayoutParams(-1, -1));
        }
    }

    void emit(String kind, Object data) {
        if (bridge != null) bridge.emit(kind, data);
    }

    @Override protected void onResume() {
        super.onResume();
        if (bridge != null) bridge.onVisible(true);
        emit("visible", true);
    }

    @Override protected void onPause() {
        if (bridge != null) bridge.onVisible(false);
        emit("visible", false);
        super.onPause();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == QrOverlay.PERMISSION_REQUEST && bridge != null) {
            bridge.onCameraPermission(grantResults);
        } else if (requestCode == Updates.NOTIFY_REQUEST && bridge != null) {
            bridge.onNotificationPermission();
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == PluginWebView.FILE_REQUEST) {
            if (bridge != null) bridge.onFiles(resultCode, data);
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            Log.i("Peek", "down " + event.getEventTime());
        }
        return super.dispatchTouchEvent(event);
    }
}
