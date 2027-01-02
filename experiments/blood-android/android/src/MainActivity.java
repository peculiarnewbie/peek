package dev.peek.blood;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.system.ErrnoException;
import android.system.Os;
import android.util.Log;
import android.view.MotionEvent;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import dev.peek.app.Pixels;
import dev.peek.app.Routes;
import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.bloodlang.ui.BloodView;
import org.json.JSONException;
import org.json.JSONObject;

/** Holds the saved machines and the app's own desktop view, and draws neither: that is Blood's. */
public final class MainActivity extends Activity {
    /** Codes for BloodView.postEvent(), as main.blood reads them. */
    private static final int REACH = 1, SIZE = 2, CLOSED = 3;
    private static final Handler UI = new Handler(Looper.getMainLooper());
    private static volatile MainActivity shown;

    /** Each line: name, host, token. */
    private String[][] machines = {};
    private BloodView view;
    private Pixels pixels;
    private int connection, width, height;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        // Where pipeline-cache.patch keeps compiled shaders. measure.py leaves it out to time Blood as it comes.
        if (!getIntent().getBooleanExtra("stock", false)) {
            try {
                Os.setenv("BLOOD_PIPELINE_CACHE", new File(getCodeCacheDir(), "pipelines").getPath(), true);
            } catch (ErrnoException ignored) {}
        }
        load();
        shown = this;
        System.loadLibrary("peek");
        getWindow().setDecorFitsSystemWindows(false);
        // Blend as Android and browsers do, so that the colours are those of styles.css.
        view = new BloodView(this, BloodView.Blending.SRGB, BloodView.SurfaceMode.TRANSLUCENT);
        // A media overlay lies behind the window, which would cut the desktop's view out of the picture.
        ((SurfaceView) view.getChildAt(0)).setZOrderOnTop(true);
        view.setId(1);
        view.setDarkStatusBarIcons(false);
        setContentView(view);
        probe();
    }

    @Override protected void onDestroy() {
        if (pixels != null) pixels.stop();
        if (shown == this) shown = null;
        super.onDestroy();
    }

    /** There is no pairing here: "--ez test true" saves the test host, and "--ez test false" forgets it. */
    private void load() {
        File file = new File(getFilesDir(), "machines");
        try {
            if (getIntent().hasExtra("test")) {
                String line = getIntent().getBooleanExtra("test", false) ? "Input recorder\tpeek.test:19321\t" + "0".repeat(64) : "";
                Files.write(file.toPath(), line.getBytes(StandardCharsets.UTF_8));
            }
            if (!file.exists()) return;
            String text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
            if (!text.isEmpty()) machines = text.lines().map(l -> l.split("\t")).toArray(String[][]::new);
        } catch (IOException e) {
            Log.w("Peek", "machines: " + e);
        }
    }

    /** Whether each machine answers, as the list asks on opening. */
    private void probe() {
        for (int i = 0; i < machines.length; i++) {
            byte index = (byte) i;
            String url = Routes.rewriteUrl("https://" + machines[i][1] + "/.well-known/peek");
            new Thread(() -> {
                boolean up = false;
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(4000);
                    c.setReadTimeout(4000);
                    up = c.getResponseCode() == 200;
                    c.disconnect();
                } catch (IOException ignored) {}
                byte[] answer = {index, (byte) (up ? 1 : 2)};
                UI.post(() -> view.postEvent(REACH, answer));
            }).start();
        }
    }

    // Blood's calls (bridge.c), on BloodView's thread.

    static byte[] machines() {
        StringBuilder out = new StringBuilder();
        MainActivity a = shown;
        if (a != null) for (String[] m : a.machines) out.append(m[0]).append('\t').append(m[1]).append('\n');
        return out.toString().getBytes(StandardCharsets.UTF_8);
    }

    static void desktop(int index) {
        UI.post(() -> { if (shown != null) shown.open(index); });
    }

    static void place(float x, float y, float w, float h) {
        UI.post(() -> {
            MainActivity a = shown;
            if (a == null || a.pixels == null) return;
            try {
                a.pixels.place(new JSONObject().put("viewport", a.view.getWidth() / a.getResources().getDisplayMetrics().density)
                        .put("left", x).put("top", y).put("width", w).put("height", h));
            } catch (JSONException e) {
                throw new IllegalStateException(e);
            }
        });
    }

    private void open(int index) {
        width = height = 0;
        if (index < 0) {
            connection++;
            if (pixels != null) {
                pixels.stop();
                pixels.setVisibility(View.INVISIBLE);
            }
            return;
        }
        if (pixels == null) {
            pixels = new Pixels(this, this::screen);
            ((ViewGroup) view.getParent()).addView(pixels, 0, new ViewGroup.LayoutParams(-1, -1));
        }
        pixels.setVisibility(View.VISIBLE);
        try {
            // What transport.ts asks for with the settings as they come.
            pixels.open(new JSONObject().put("n", ++connection).put("base", "https://" + machines[index][1])
                    .put("token", machines[index][2]).put("q", "med").put("scale", 1).put("auto", true).put("fps", 60)
                    .put("mon", 0).put("soft", false).put("lossless", true).put("vis", true).put("copy", true)
                    .put("strip", true).put("pal", true).put("cache", true).put("webp", true).put("vid", 2).put("stat", true));
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private void screen(String kind, Object data) {
        JSONObject d = (JSONObject) data;
        if (d.optInt("n") != connection) return;
        try {
            switch (d.getString("t")) {
                case "open" -> {
                    pixels.send(new JSONObject().put("t", "vis").put("v", true));
                    pixels.send(new JSONObject().put("t", "clipimg").put("on", true));
                }
                case "frames" -> {
                    if (d.getInt("w") == width && d.getInt("h") == height) return;
                    width = d.getInt("w");
                    height = d.getInt("h");
                    view.postEvent(SIZE, ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putInt(width).putInt(height).array());
                }
                // Not connected again, which is a decision this experiment leaves out.
                case "closed", "bad" -> view.postEvent(CLOSED, null);
            }
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /** As PeekActivity does, for measure.py. */
    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) Log.i("Peek", "down " + event.getEventTime());
        return super.dispatchTouchEvent(event);
    }
}
