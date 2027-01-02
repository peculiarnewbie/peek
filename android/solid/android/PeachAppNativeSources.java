package dev.peach.core;

import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.Settings;
import android.util.Log;
import android.view.ContentInfo;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.widget.EditText;
import android.widget.Toast;
import dev.peek.app.ClipImages;
import androidx.core.view.ContentInfoCompat;
import dev.peek.app.Downloads;
import dev.peek.app.Pixels;
import dev.peek.app.PluginWebView;
import dev.peek.app.QrOverlay;
import dev.peek.app.Routes;
import dev.peek.app.Updates;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.function.BiConsumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class PeachAppNativeSources implements PeachActivity.NativeSources {
    /** The page starts once in a process, and Android can make another Activity in the same one. */
    private static boolean listening;
    private final PeekActivity activity;
    private final ArrayDeque<String> queue = new ArrayDeque<>();
    private BiConsumer<String, String> receiver;
    private Pixels pixels;
    /** Something else is over the desktop. */
    private boolean hidden;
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
        // Once One knows this bridge: the page answers at once.
        if (listening) new Handler(Looper.getMainLooper()).post(bridge::startOver);
        return bridge;
    }

    /** An image pasted into a text field, until the page says it is for the machine. */
    private byte[] pasted;

    private PeachAppNativeSources(PeekActivity activity) {
        this.activity = activity;
        // One's text fields take text only, and Android's keyboards ask the field when it gets the focus.
        activity.getWindow().getDecorView().getViewTreeObserver().addOnGlobalFocusChangeListener((before, now) -> {
            if (now instanceof EditText field) field.setOnReceiveContentListener(new String[]{"image/*"}, (view, content) -> paste(content));
        });
    }

    private ContentInfo paste(ContentInfo content) {
        var parts = ContentInfoCompat.partition(content, item -> item.getUri() != null);
        if (parts.first != null) {
            ClipImages.read(activity, parts.first.getClip().getItemAt(0).getUri(), png -> {
                if (closed) return;
                pasted = png;
                emit("image", true);
            });
        }
        return parts.second;
    }

    /** The page waits for an answer from the Activity before, and has things open that went with it. */
    private void startOver() {
        if (closed) return;
        queue.addFirst("{\"kind\":\"recreated\"}");
        receiver = (data, error) -> PeachHost.deliverNativeSourceReply(-1, data, error);
        deliver();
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

    void onVisible(boolean visible) {
        if (qr != null) qr.onVisible(visible);
    }

    void onFiles(int result, Intent data) {
        if (frames != null) frames.onFiles(result, data);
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
        // All at once: events can come faster than the page asks for the next.
        String events = "[" + String.join(",", queue) + "]";
        queue.clear();
        next.accept(events, null);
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
                        listening = true;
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
                    case "copyImage" -> {
                        String base = args.getString("base");
                        if (Routes.machine(URI.create(base))) ClipImages.fetch(activity.getApplicationContext(), Routes.rewriteUrl(base), args.getString("id"));
                    }
                    case "sendImage" -> {
                        if (pixels != null && pasted != null) pixels.sendImage(pasted);
                        pasted = null;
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
                            pixels.setVisibility(hidden ? View.INVISIBLE : View.VISIBLE);
                            activity.attachPixelsBehind(pixels);
                        }
                        pixels.open(args);
                    }
                    case "send" -> { if (pixels != null) pixels.send(args); }
                    case "rect" -> { if (pixels != null) pixels.place(args); }
                    case "hide" -> {
                        hidden = args.getBoolean("hidden");
                        if (pixels != null) pixels.setVisibility(hidden ? View.INVISIBLE : View.VISIBLE);
                    }
                    case "close" -> { if (pixels != null) pixels.stop(); }
                    case "qrStart" -> {
                        if (qr == null) qr = new QrOverlay(activity, this::emit);
                        qr.start();
                    }
                    case "qrNote" -> { if (qr != null) qr.note(args.getString("text")); }
                    case "fullscreen" -> {
                        WindowInsetsController bars = activity.getWindow().getInsetsController();
                        if (bars != null && args.getBoolean("on")) {
                            bars.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                            bars.hide(WindowInsets.Type.systemBars());
                        } else if (bars != null) {
                            bars.show(WindowInsets.Type.systemBars());
                        }
                    }
                    case "save" -> {
                        byte[] file = Base64.getDecoder().decode(args.getString("data"));
                        String name = args.getString("name");
                        Downloads.inBackground(activity, () -> Downloads.save(activity, name, new ByteArrayInputStream(file), file.length));
                    }
                    case "appSettings" -> activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", activity.getPackageName(), null)));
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
