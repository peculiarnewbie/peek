package dev.peek.android;

import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Bitmap;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

import static dev.peek.android.Ui.*;

final class Viewer implements Transport.Listener {
    final Ui ui;
    final LinearLayout layout;
    private final LinearLayout bar, controls, keyboard, notice;
    private final TextView subtitle, message, quality, retryButton;
    private EditText draft;
    private final View keys;
    private final Desktop desktop;
    private final Machines store;
    private final Machines.Machine machine;
    private final Runnable repair;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable reconnect = this::start;
    private Transport.Stream stream;
    private JSONArray monitors;
    private boolean viewOnly = true, blocked, clipboard, live, immersive;
    private int retries, sentScale;
    private String lastClip;

    Viewer(Ui ui, Machines store, Machines.Machine machine, Runnable close, Runnable repair) {
        this.ui = ui;
        this.store = store;
        this.machine = machine;
        this.repair = repair;

        // Network events are posted to the main looper. Overlap the handshake
        // with constructing the UI and installing the activity content view.
        desktop = new Desktop(this);
        connect();
        layout = ui.column();
        bar = ui.row();
        ui.pad(bar, 6, 4);
        ui.add(bar, ui.iconButton("back", "Disconnect", close), 48, 48, 0, 0);
        LinearLayout labels = ui.column();
        ui.block(labels, ui.single(machine.label(), 17, INK, true), 0);
        subtitle = ui.single("Connecting…", 13, MUTED, false);
        ui.block(labels, subtitle, 3);
        ui.fill(bar, labels);
        ui.add(bar, ui.iconButton("more", "Session options", this::options), 48, 48, 0, 0);
        ui.block(layout, bar, 0);

        FrameLayout stage = new FrameLayout(ui.activity);
        stage.addView(desktop, MATCH, MATCH);
        notice = ui.column();
        notice.setGravity(Gravity.CENTER);
        ui.pad(notice, 32, 20);
        message = ui.text("Connecting…", 16, MUTED, false);
        message.setGravity(Gravity.CENTER);
        ui.block(notice, message, 0);
        retryButton = ui.button("Retry", true, this::start);
        retryButton.setVisibility(View.GONE);
        ui.add(notice, retryButton, WRAP, WRAP, 18, 0);
        stage.addView(notice, new FrameLayout.LayoutParams(MATCH, WRAP, Gravity.CENTER));
        ui.add(layout, stage, MATCH, 0, 0, 1);

        controls = ui.row();
        ui.pad(controls, 10, 5);
        quality = ui.single(Wire.NAMES[machine.preset], 15, GREEN, true);
        quality.setGravity(Gravity.CENTER);
        ui.action(quality, TINT, 14, this::quality);
        ui.pad(quality, 14, 10);
        ui.add(controls, quality, WRAP, WRAP, 0, 0);
        TextView fit = ui.single("Fit", 16, INK, true);
        fit.setGravity(Gravity.CENTER);
        ui.action(fit, BG, 18, desktop::fit);
        ui.add(controls, fit, 0, 48, 0, 1);
        keys = ui.iconButton("keys", "Keyboard", this::toggleKeyboard);
        keys.setVisibility(View.GONE);
        ui.add(controls, keys, 52, 48, 0, 0);
        ui.add(controls, ui.iconButton("fit", "Full screen", () -> fullScreen(true)), 52, 48, 0, 0);
        ui.block(layout, controls, 0);

        keyboard = ui.column();
        keyboard.setVisibility(View.GONE);
        ui.block(layout, keyboard, 0);
    }

    private void buildKeyboard() {
        HorizontalScrollView strip = new HorizontalScrollView(ui.activity);
        strip.setHorizontalScrollBarEnabled(false);
        LinearLayout shortcuts = ui.row();
        String[][] bindings = {{"Esc", "Escape"}, {"Tab", "Tab"}, {"⌫", "Backspace"}, {"Enter", "Enter"},
                {"←", "ArrowLeft"}, {"↑", "ArrowUp"}, {"↓", "ArrowDown"}, {"→", "ArrowRight"},
                {"Ctrl C", "ControlLeft", "KeyC"}, {"Ctrl V", "ControlLeft", "KeyV"},
                {"Ctrl Z", "ControlLeft", "KeyZ"}, {"Alt Tab", "AltLeft", "Tab"}, {"Win", "MetaLeft"}};
        for (String[] binding : bindings) {
            TextView shortcut = ui.button(binding[0], false, () -> {
                for (int i = 1; i < binding.length; i++) key(binding[i], true);
                for (int i = binding.length - 1; i > 0; i--) key(binding[i], false);
            });
            ui.add(shortcuts, shortcut, WRAP, 44, 0, 0);
        }
        strip.addView(shortcuts);
        ui.block(keyboard, strip, 0);
        LinearLayout compose = ui.row();
        ui.pad(compose, 6, 6);
        draft = ui.field("Type on computer", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        draft.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        draft.setOnEditorActionListener((v, action, event) -> {
            if (event == null || event.getAction() == KeyEvent.ACTION_DOWN) sendDraft();
            return true;
        });
        draft.setOnKeyListener((v, code, e) -> {
            if (code != KeyEvent.KEYCODE_DEL || draft.length() > 0) return false;
            key("Backspace", e.getAction() == KeyEvent.ACTION_DOWN);
            return true;
        });
        ui.fill(compose, draft);
        ui.add(compose, ui.button("Send", true, this::sendDraft), WRAP, 52, 0, 0);
        ui.block(keyboard, compose, 0);
    }

    private void toggleKeyboard() {
        if (keyboard.getVisibility() == View.VISIBLE) {
            ui.hideKeyboard();
            keyboard.setVisibility(View.GONE);
            desktop.requestFocus();
        } else if (control()) {
            if (draft == null) buildKeyboard();
            keyboard.setVisibility(View.VISIBLE);
            draft.requestFocus();
            draft.post(() -> ui.activity.getSystemService(InputMethodManager.class)
                    .showSoftInput(draft, InputMethodManager.SHOW_IMPLICIT));
        }
    }

    private void fullScreen(boolean on) {
        if (keyboard.getVisibility() == View.VISIBLE) toggleKeyboard();
        immersive = on;
        bar.setVisibility(on ? View.GONE : View.VISIBLE);
        controls.setVisibility(on ? View.GONE : View.VISIBLE);
        var controller = ui.activity.getWindow().getInsetsController();
        int bars = android.view.WindowInsets.Type.systemBars();
        if (on) {
            controller.setSystemBarsBehavior(android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(bars);
            toast("Use Back to show controls");
        } else controller.show(bars);
    }

    boolean back() {
        if (keyboard.getVisibility() == View.VISIBLE) toggleKeyboard();
        else if (immersive) fullScreen(false);
        else return false;
        return true;
    }

    private void sendDraft() {
        if (!control()) return;
        if (draft.length() == 0) {
            key("Enter", true);
            key("Enter", false);
        } else {
            input("type", "s", draft.getText().toString());
            draft.setText("");
        }
    }

    private void toast(String text) { Toast.makeText(ui.activity, text, Toast.LENGTH_SHORT).show(); }

    private void options() {
        List<String> labels = new ArrayList<>();
        List<Runnable> actions = new ArrayList<>();
        if (monitors != null) for (int i = 0; i < monitors.length(); i++) {
            JSONObject m = monitors.optJSONObject(i);
            if (m == null) continue;
            final int mon = i;
            labels.add("Display " + (i + 1) + "  ·  " + m.optInt("w") + " × " + m.optInt("h")
                    + (machine.monitor == i ? "   ✓" : ""));
            actions.add(() -> {
                if (machine.monitor == mon) return;
                rememberDisplay(mon);
                stop();
                desktop.fit();
                start();
            });
        }
        labels.add("Picture quality");
        actions.add(this::quality);
        if (control() && clipboard) {
            ClipboardManager clips = ui.activity.getSystemService(ClipboardManager.class);
            labels.add("Send phone clipboard text");
            actions.add(() -> {
                ClipData data = clips.getPrimaryClip();
                CharSequence value = data == null ? null : data.getItemAt(0).getText();
                if (value == null || value.length() == 0) toast("No clipboard text");
                else input("clip", "s", value.toString());
            });
            if (lastClip != null) {
                labels.add("Copy remote clipboard text");
                actions.add(() -> clips.setPrimaryClip(ClipData.newPlainText("Peek", lastClip)));
            }
        }
        labels.add("Touch controls");
        actions.add(() -> new AlertDialog.Builder(ui.activity).setTitle("Touch controls")
                .setMessage("Pinch to zoom. Pan with two fingers while zoomed in. Tap Fit to reset.\n\n"
                        + (viewOnly ? "This computer only allows viewing." :
                        "Tap to click. Hold for a right click. Drag with one finger to select. Scroll with two fingers at the fitted size."))
                .setPositiveButton("Got it", null).show());
        labels.add("Reconnect");
        actions.add(this::start);
        new AlertDialog.Builder(ui.activity).setTitle(machine.label()).setItems(labels.toArray(new String[0]),
                (d, i) -> actions.get(i).run()).show();
    }

    private void quality() {
        new AlertDialog.Builder(ui.activity).setTitle("Picture quality")
                .setSingleChoiceItems(Wire.NAMES, machine.preset, (d, i) -> {
                    machine.preset = i;
                    store.save(machine);
                    quality.setText(Wire.NAMES[i]);
                    if (stream != null) {
                        sentScale = scale();
                        send("cfg", "q", Wire.QUALITY[i], "scale", sentScale, "auto", Wire.SCALE[i] == 0,
                                "fps", Wire.FPS[i], "soft", Wire.SOFT[i], "lossless", true);
                    }
                    d.dismiss();
                }).show();
    }

    private void rememberDisplay(int selected) {
        JSONObject m = monitors == null ? null : monitors.optJSONObject(selected);
        if (m == null) return;
        int w = m.optInt("w"), h = m.optInt("h");
        if (machine.monitor == selected && w == machine.width && h == machine.height) return;
        machine.monitor = selected;
        machine.width = w;
        machine.height = h;
        store.save(machine);
    }

    private int scale() {
        int fixed = Wire.SCALE[machine.preset];
        if (fixed != 0) return fixed;
        if (desktop.zoom() > 1.25f) return 1;
        var bounds = ui.activity.getWindowManager().getCurrentWindowMetrics().getBounds();
        int w = desktop.getWidth() > 0 ? desktop.getWidth() : bounds.width();
        int h = desktop.getHeight() > 0 ? desktop.getHeight() : bounds.height();
        return machine.width > w * 1.4 || machine.height > h * 1.4 ? 2 : 1;
    }

    void updateScale() {
        if (!live || stream == null) return;
        int next = scale();
        if (sentScale == next) return;
        sentScale = next;
        send("cfg", "scale", next, "auto", true);
    }

    void resume() {
        if (stream == null) start();
    }

    private void connect() {
        stream = new Transport.Stream(this);
        sentScale = scale();
        stream.open(machine, sentScale);
    }

    void start() {
        stop();
        message.setText("Connecting…");
        subtitle.setText("Connecting…");
        notice.setVisibility(View.VISIBLE);
        retryButton.setVisibility(View.GONE);
        connect();
    }

    void leave() {
        if (immersive) fullScreen(false);
        stop();
    }

    void stop() {
        main.removeCallbacks(reconnect);
        desktop.clear();
        if (stream != null) {
            if (control()) send("rel");
            stream.stop();
            stream = null;
        }
        live = false;
        viewOnly = true;
        blocked = clipboard = false;
        lastClip = null;
        keys.setVisibility(View.GONE);
        if (keyboard.getVisibility() == View.VISIBLE) toggleKeyboard();
    }

    @Override public void hello(JSONObject m) {
        monitors = m.optJSONArray("monitors");
        viewOnly = m.optBoolean("viewOnly", true);
        clipboard = m.optBoolean("clipboard");
        rememberDisplay(m.optInt("mon", 0));
        updateStatus();
        updateScale();
    }

    private void updateStatus() {
        boolean active = control();
        keys.setVisibility(active ? View.VISIBLE : View.GONE);
        if (!active && keyboard.getVisibility() == View.VISIBLE) toggleKeyboard();
        String mode = viewOnly ? "View only" : blocked ? "Input blocked" : "Remote control";
        subtitle.setText("Display " + (machine.monitor + 1) + "  ·  " + mode);
        subtitle.setTextColor(active ? GREEN : MUTED);
    }

    @Override public void draw(Frame frame, Bitmap[] tiles) {
        desktop.compose(frame, tiles);
        if (!live) {
            retries = 0;
            live = true;
            notice.setVisibility(View.GONE);
            updateStatus();
            updateScale();
        }
    }

    @Override public void status(String kind, JSONObject m) {
        if (kind.equals("blocked")) {
            blocked = m.optBoolean("v");
            if (blocked) {
                desktop.cancelGesture();
                send("rel");
            }
            updateStatus();
        } else if (kind.equals("clip") && clipboard) lastClip = m.optString("s");
    }

    @Override public void disconnected(String reason, boolean retry) {
        stop();
        if (immersive) fullScreen(false);
        boolean automatic = retry && retries < 3;
        subtitle.setText(automatic ? "Reconnecting…" : "Disconnected");
        notice.setVisibility(View.VISIBLE);
        message.setText(reason);
        retryButton.setText(retry ? "Retry now" : "Pair again");
        retryButton.setOnClickListener(v -> { if (retry) { retries = 0; start(); } else repair.run(); });
        retryButton.setVisibility(View.VISIBLE);
        if (automatic) main.postDelayed(reconnect, 1000L << retries++);
    }

    boolean control() { return live && !viewOnly && !blocked; }

    void input(String type, Object... args) {
        if (control()) send(type, args);
    }

    private void key(String code, boolean down) { input("k", "c", code, "d", down ? 1 : 0); }

    private void send(String type, Object... args) {
        if (stream == null) return;
        try {
            JSONObject message = new JSONObject().put("t", type);
            for (int i = 0; i < args.length; i += 2) message.put((String) args[i], args[i+1]);
            stream.send(message);
        } catch (JSONException impossible) { throw new AssertionError(impossible); }
    }
}
