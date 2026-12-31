package dev.peek.blood;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.*;
import android.os.*;
import android.system.ErrnoException;
import android.system.Os;
import android.util.Log;
import android.view.*;
import android.widget.EditText;
import android.widget.FrameLayout;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import static java.nio.charset.StandardCharsets.UTF_8;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import okio.ByteString;
import org.bloodlang.ui.BloodView;

/** The Activity is a lifetime for BloodView and its socket, never a protocol parser. */
public final class MainActivity extends Activity {
    static volatile MainActivity current;
    int options;
    private BloodView view;
    private Display display;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private volatile long generation;
    private WebSocket socket;
    private boolean captured;
    private float density;
    private final RectF stage = new RectF();

    private static final class Http {
        static final OkHttpClient client = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(5, TimeUnit.SECONDS).readTimeout(7, TimeUnit.SECONDS)
            .pingInterval(8, TimeUnit.SECONDS).build();
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            Os.setenv("BLOOD_PIPELINE_CACHE", new File(getCodeCacheDir(), "pipelines").getPath(), true);
        } catch (ErrnoException ignored) {}
        boolean vulkan = Build.TEST && getIntent().getBooleanExtra("vulkan", false);
        options = (Build.TEST ? 1 : 0) | (vulkan ? 2 : 0);
        current = this;
        System.loadLibrary("peek");
        getWindow().setDecorFitsSystemWindows(false);
        density = getResources().getDisplayMetrics().density;
        view = new BloodView(this, BloodView.Blending.SRGB,
                vulkan ? BloodView.SurfaceMode.OPAQUE : BloodView.SurfaceMode.TRANSLUCENT);
        view.setDarkStatusBarIcons(false);
        FrameLayout root = new FrameLayout(this);
        if (!vulkan) {
            ((SurfaceView)view.getChildAt(0)).setZOrderOnTop(true);
            display = new Display();
            root.addView(display);
        }
        root.addView(view);
        setContentView(root);
    }

    @Override protected void onResume() { super.onResume(); view.postEvent(20, null); }
    @Override protected void onPause() { view.postEvent(21, null); super.onPause(); }
    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused && view != null) view.postEvent(22, null);
    }
    @Override protected void onDestroy() {
        if (current == this) current = null;
        super.onDestroy();
    }

    private static ByteBuffer buffer(int n) { return ByteBuffer.allocate(n).order(ByteOrder.LITTLE_ENDIAN); }
    private void event(long id, int kind, byte[] bytes) {
        if (generation != id && kind != 5) return;
        ByteBuffer b = buffer(8 + (bytes == null ? 0 : bytes.length)).putLong(id);
        if (bytes != null) b.put(bytes);
        view.postEvent(kind, b.array());
    }

    private static String text(byte[] b) { return b == null ? "" : new String(b, UTF_8); }

    private static Request request(byte[] address, byte[] origin) {
        String url = text(address);
        if (Build.TEST) url = url.replaceFirst("^(?:wss|https)://peek\\.test:19321/", "http://127.0.0.1:19321/");
        return new Request.Builder().url(url).header("Origin", text(origin)).header("Cache-Control", "no-store").build();
    }

    private void open(long id, byte[] address, byte[] origin) {
        generation = id;
        try {
            socket = Http.client.newWebSocket(request(address, origin), new WebSocketListener() {
                @Override public void onOpen(WebSocket ws, Response r) { event(id, 1, null); }
                @Override public void onMessage(WebSocket ws, String data) { event(id, 2, data.getBytes(UTF_8)); }
                @Override public void onMessage(WebSocket ws, ByteString data) {
                    if (generation != id) return;
                    ByteBuffer b = buffer(data.size() + 8).putLong(id);
                    data.copyInto(0, b.array(), 8, data.size());
                    view.postEvent(4, b.array());
                }
                @Override public void onClosing(WebSocket ws, int code, String reason) {
                    ws.close(1000, null);
                    event(id, 3, buffer(4).putInt(code).array());
                }
                @Override public void onFailure(WebSocket ws, Throwable t, Response r) {
                    event(id, 3, new byte[4]);
                }
            });
        } catch (RuntimeException error) { event(id, 3, new byte[4]); }
    }

    private void fetch(long id, byte[] address, byte[] origin) {
        Http.client.newCall(request(address, origin)).enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException e) { event(id, 10, null); }
            @Override public void onResponse(Call call, Response response) {
                try (response) {
                    event(id, 10, response.isSuccessful() ? response.body().byteStream().readNBytes(ClipImages.MAX + 1) : null);
                } catch (IOException e) { event(id, 10, null); }
            }
        });
    }

    private void paste(long id) {
        if (generation != id || !hasWindowFocus()) return;
        ClipData clip = getSystemService(ClipboardManager.class).getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) return;
        ClipData.Item item = clip.getItemAt(0);
        if (item.getText() != null) event(id, 18, item.getText().toString().getBytes(UTF_8));
        else if (item.getUri() != null) ClipImages.read(this, item.getUri(), b -> event(id, 19, b));
    }

    // Called only by the BloodView worker, including shutdown on detach.
    void shutdown() {
        generation = 0;
        if (socket != null) socket.close(1000, null);
        socket = null;
    }

    byte[] read(byte[] name) { return getPreferences(0).getString(text(name), "").getBytes(UTF_8); }

    void command(int kind, long id, long at, byte[] data, byte[] extra) {
        switch (kind) {
            case 1 -> open(id, data, extra);
            case 2 -> { if (generation == id) shutdown(); }
            case 3 -> { if (socket != null && generation == id) socket.send(text(data)); }
            case 4 -> { if (socket != null && generation == id) socket.send(ByteString.of(data)); }
            case 5, 11 -> ui.postAtTime(() -> event(id, kind, null), at);
            case 6, 12 -> ui.post(() -> view.postOnAnimation(() -> event(id, kind, null)));
            case 7 -> getPreferences(0).edit().putString(text(data), text(extra)).apply();
            case 8, 9 -> ui.post(() -> {
                if (id != generation || !hasWindowFocus()) return;
                try {
                    if (kind == 8) getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Peek", text(data)));
                    else ClipImages.copy(this, data);
                } catch (IOException | RuntimeException ignored) {}
            });
            case 10 -> fetch(id, data, extra);
            case 13 -> ui.post(() -> view.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS));
            case 14 -> ui.post(() -> {
                stage.setEmpty();
                captured = false;
                view.setKeepScreenOn(false);
                if (display != null) display.clear();
            });
            case 16 -> { if (Build.TEST) Log.i("Peek", "frame Vulkan"); }
            case 18 -> ui.post(() -> paste(id));
        }
    }

    void place(float l, float t, float width, float height, float x, float y, float w, float h, float cx, float cy) {
        ui.post(() -> {
            density = getResources().getDisplayMetrics().density;
            stage.set(l*density, t*density, (l+width)*density, (t+height)*density);
            view.setKeepScreenOn(true);
            if (display != null) {
                display.dest.set((l+x)*density, (t+y)*density, (l+x+w)*density, (t+y+h)*density);
                display.px = (l+x+w*cx)*density;
                display.py = (t+y+h*cy)*density;
                display.invalidate();
            }
        });
    }

    void decoded(long id, int error) { event(id, 23, new byte[]{(byte)error}); }

    boolean present(ByteBuffer bytes, int w, int h) { return display.publish(bytes, w, h); }

    private final class Display extends View {
        final Paint filter = new Paint(Paint.FILTER_BITMAP_FLAG);
        final Paint pointer = new Paint(Paint.ANTI_ALIAS_FLAG);
        final RectF dest = new RectF();
        float px, py;
        // Only pending and spare are writable. A recorded draw can outlive
        // onDraw, so retire its bitmap after the replacement frame commits.
        private Bitmap front, pending, spare;
        private long epoch;
        private boolean first;
        Display() { super(MainActivity.this); }
        synchronized boolean publish(ByteBuffer bytes, int w, int h) {
            try {
                Bitmap writable = pending;
                if (writable == null) { writable = spare; spare = null; }
                pending = null;
                if (writable == null || writable.getWidth() != w || writable.getHeight() != h)
                    writable = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                writable.copyPixelsFromBuffer(bytes);
                pending = writable;
                postInvalidate();
                return true;
            } catch (RuntimeException | OutOfMemoryError e) { return false; }
        }
        synchronized void clear() { epoch++; front = pending = spare = null; first = false; invalidate(); }
        @Override protected synchronized void onDraw(Canvas canvas) {
            if (dest.isEmpty()) return;
            if (pending != null) {
                Bitmap retired = front;
                front = pending;
                pending = null;
                long stamp = epoch;
                if (retired != null && canvas.isHardwareAccelerated()) {
                    getViewTreeObserver().registerFrameCommitCallback(() -> {
                        synchronized (Display.this) {
                            if (stamp == epoch && spare == null) spare = retired;
                        }
                    });
                }
            }
            if (front == null) return;
            canvas.clipRect(stage);
            canvas.drawBitmap(front, null, dest, filter);
            pointer.setColor(Color.BLACK);
            canvas.drawCircle(px, py, 5*density, pointer);
            pointer.setColor(Color.WHITE);
            canvas.drawCircle(px, py, 3.5f*density, pointer);
            if (Build.TEST && !first) { Log.i("Peek", "frame View"); first = true; }
        }
    }

    private void motion(int kind, int id, float x, float y) {
        event(generation, 15, buffer(16).putInt(kind).putInt(id).putFloat(x).putFloat(y).array());
    }

    @Override public boolean dispatchTouchEvent(MotionEvent e) {
        int a = e.getActionMasked();
        if (a == MotionEvent.ACTION_DOWN) {
            if (Build.TEST) Log.i("Peek", "down " + e.getEventTime());
            captured = stage.contains(e.getX(), e.getY());
        }
        if (!captured) return super.dispatchTouchEvent(e);
        if (a == MotionEvent.ACTION_CANCEL) motion(3, 0, 0, 0);
        else for (int i = 0; i < e.getPointerCount(); i++) {
            if (a != MotionEvent.ACTION_MOVE && i != e.getActionIndex()) continue;
            boolean mouse = e.getToolType(i) == MotionEvent.TOOL_TYPE_MOUSE;
            int kind = mouse ? 5 : a == MotionEvent.ACTION_MOVE ? 1 :
                    a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_POINTER_UP ? 2 : 0;
            motion(kind, mouse ? e.getButtonState() : e.getPointerId(i),
                    (e.getX(i)-stage.left)/density, (e.getY(i)-stage.top)/density);
        }
        if (a == MotionEvent.ACTION_CANCEL || a == MotionEvent.ACTION_UP) captured = false;
        return true;
    }

    @Override public boolean dispatchGenericMotionEvent(MotionEvent e) {
        if (!stage.contains(e.getX(), e.getY())) return super.dispatchGenericMotionEvent(e);
        if (e.getActionMasked() == MotionEvent.ACTION_SCROLL)
            motion(4, 0, e.getAxisValue(MotionEvent.AXIS_HSCROLL)*40, -e.getAxisValue(MotionEvent.AXIS_VSCROLL)*40);
        else if (e.getActionMasked() == MotionEvent.ACTION_HOVER_MOVE)
            motion(5, e.getButtonState(), (e.getX()-stage.left)/density, (e.getY()-stage.top)/density);
        else return super.dispatchGenericMotionEvent(e);
        return true;
    }

    @Override public boolean dispatchKeyEvent(KeyEvent e) {
        if (!stage.isEmpty() && !(getCurrentFocus() instanceof EditText) && !e.isSystem() &&
                e.getKeyCode() != KeyEvent.KEYCODE_BACK && e.getAction() != KeyEvent.ACTION_MULTIPLE) {
            event(generation, e.getAction() == KeyEvent.ACTION_DOWN ? 16 : 17,
                    buffer(12).putInt(e.getKeyCode()).putInt(e.getMetaState()).putInt(e.getRepeatCount()).array());
            return true;
        }
        return super.dispatchKeyEvent(e);
    }
}
