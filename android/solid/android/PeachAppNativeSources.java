package dev.peach.core;

import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import android.view.View;
import android.widget.Toast;
import dev.peek.app.Pixels;
import dev.peek.app.PluginWebView;
import dev.peek.app.QrOverlay;
import dev.peek.app.Updates;
import java.util.ArrayDeque;
import java.util.function.BiConsumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class PeachAppNativeSources implements PeachActivity.NativeSources {
    private final PeekActivity activity;
    private final ArrayDeque<String> queue = new ArrayDeque<>();
    private BiConsumer<String, String> receiver;
    private Pixels pixels;
    private PluginWebView frames;
    private QrOverlay qr;
    private Updates updates;
    private boolean closed;

    static PeachActivity.NativeSources attach(PeachActivity context, BiConsumer<String, String> emit) {
        PeekActivity a = PeekActivity.creating;
        if (a == null) return null;
        PeachAppNativeSources bridge = new PeachAppNativeSources(a);
        a.bridge = bridge;
        a.flushPendingRoute();
        return bridge;
    }

    private PeachAppNativeSources(PeekActivity activity) {
        this.activity = activity;
    }

    @Override public void close() {
        activity.runOnUiThread(() -> {
            closed = true;
            receiver = null;
            if (pixels != null) pixels.stop();
            if (frames != null) frames.closeAll();
            if (qr != null) qr.stop();
            if (updates != null) updates.close();
        });
    }

    void onCameraPermission(int[] results) {
        if (qr != null) qr.onPermissionResult(results);
    }

    void onNotificationPermission() {
        if (updates != null) updates.onNotificationPermission();
    }

    void emit(String kind, Object data) {
        if (closed) return;
        try {
            queue.add(new JSONObject().put("kind", kind).put("data", data).toString());
            deliver();
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }

    private void deliver() {
        if (receiver == null || queue.isEmpty()) return;
        var next = receiver;
        receiver = null;
        next.accept(queue.remove(), null);
    }

    private void vibrate(int ms) {
        if (ms <= 0) return;
        VibratorManager vm = (VibratorManager) activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
        Vibrator v = vm != null ? vm.getDefaultVibrator() : null;
        if (v != null && v.hasVibrator()) {
            v.vibrate(VibrationEffect.createOneShot(Math.min(ms, 200), VibrationEffect.DEFAULT_AMPLITUDE));
        }
    }

    private void showConfirm(int id, String message) {
        if (closed || activity.isDestroyed() || activity.isFinishing()) {
            emitConfirm(id, false);
            return;
        }
        new AlertDialog.Builder(activity)
                .setMessage(message)
                .setNegativeButton("Cancel", (d, w) -> emitConfirm(id, false))
                .setPositiveButton("Confirm", (d, w) -> emitConfirm(id, true))
                .setOnCancelListener(d -> emitConfirm(id, false))
                .show();
    }

    private void emitConfirm(int id, boolean ok) {
        try {
            emit("confirmResult", new JSONObject().put("id", id).put("ok", ok));
        } catch (JSONException ignored) {}
    }

    @Override public void call(String payload, BiConsumer<String, String> reply) {
        activity.runOnUiThread(() -> {
            if (closed) return;
            try {
                JSONArray a = new JSONArray(payload);
                if (!"Peek".equals(a.optString(0))) throw new JSONException("module");
                String method = a.getString(1);
                JSONObject args = new JSONObject(a.getString(2));
                switch (method) {
                    case "listen" -> {
                        receiver = reply;
                        activity.flushPendingRoute();
                        deliver();
                        return;
                    }
                    case "exit" -> activity.finish();
                    case "copy" -> {
                        ClipboardManager cm = activity.getSystemService(ClipboardManager.class);
                        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("Peek", args.getString("text")));
                    }
                    case "vibrate" -> vibrate(args.optInt("ms", 15));
                    case "confirm" -> showConfirm(args.getInt("id"), args.getString("message"));
                    case "link" -> {
                        Uri u = Uri.parse(args.getString("url"));
                        if ("https".equals(u.getScheme())) {
                            try { activity.startActivity(new Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE)); }
                            catch (ActivityNotFoundException e) {
                                Toast.makeText(activity, "No browser is available to open this link.", Toast.LENGTH_LONG).show();
                            }
                        }
                    }
                    case "open" -> {
                        if (pixels == null) {
                            pixels = new Pixels(activity, this::emit);
                            activity.attachPixelsBehind(pixels);
                        }
                        pixels.open(args);
                    }
                    case "send" -> { if (pixels != null) pixels.send(args); }
                    case "rect" -> { if (pixels != null) pixels.place(args); }
                    case "hide" -> {
                        if (pixels != null) pixels.setVisibility(args.getBoolean("hidden") ? View.INVISIBLE : View.VISIBLE);
                    }
                    case "close" -> { if (pixels != null) pixels.stop(); }
                    case "qrStart" -> {
                        if (qr == null) qr = new QrOverlay(activity, this::emit);
                        qr.start();
                    }
                    case "qrStop" -> { if (qr != null) qr.stop(); }
                    case "frameOpen" -> {
                        if (frames == null) frames = new PluginWebView(activity, this::emit);
                        frames.open(args);
                    }
                    case "frameRect" -> { if (frames != null) frames.rect(args); }
                    case "framePost" -> { if (frames != null) frames.post(args); }
                    case "frameClose" -> { if (frames != null) frames.close(args.getInt("id")); }
                    case "update" -> {
                        // Its events come from a worker thread.
                        if (updates == null) updates = new Updates(activity,
                                (kind, data) -> activity.runOnUiThread(() -> emit(kind, data)));
                        updates.call(args.getInt("id"), args.getString("method"));
                    }
                    default -> throw new JSONException("method: " + method);
                }
                reply.accept("true", null);
            } catch (RuntimeException | JSONException e) {
                Log.e("Peek", "native call failed: " + e.getClass().getName() + ": " + e.getMessage());
                reply.accept(null, "Native operation failed");
            }
        });
    }
}
