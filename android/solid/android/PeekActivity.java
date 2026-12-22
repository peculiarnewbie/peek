package dev.peach.core;

import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import android.view.MotionEvent;
import android.view.ViewGroup;
import android.widget.Toast;
import dev.peek.app.Pixels;
import dev.peek.app.QrOverlay;
import dev.peek.app.Routes;
import dev.peek.app.Updates;
import org.json.JSONException;
import org.json.JSONObject;

public final class PeekActivity extends PeachActivity {
    static PeekActivity creating;
    PeachAppNativeSources bridge;
    private String[] pendingRoute;

    @Override protected void onCreate(Bundle state) {
        creating = this;
        try {
            super.onCreate(state);
        } finally {
            creating = null;
        }
        handleIntent(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        boolean isLink = Intent.ACTION_VIEW.equals(action) || Intent.ACTION_SEND.equals(action);
        String[] parsed = Routes.parseIntent(intent);
        if (parsed != null) {
            // Keep one-time pairing codes out of task recreation.
            if (isLink) setIntent(new Intent(Intent.ACTION_MAIN));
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
        emit("visible", true);
    }

    @Override protected void onPause() {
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

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            Log.i("Peek", "down " + event.getEventTime());
        }
        return super.dispatchTouchEvent(event);
    }
}
