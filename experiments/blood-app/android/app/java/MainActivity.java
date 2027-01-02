package dev.peek.blood;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import org.json.JSONObject;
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
    private boolean covered;
    private float density, controls;
    private final RectF stage = new RectF();

    final Requests requests = new Requests(this);
    final Pages pages = new Pages(this);
    final Feed feed = new Feed(this);
    final TileStore tiles = new TileStore(this);
    final AudioPlayer audio = new AudioPlayer();
    private QrOverlay scan;
    // Set only by the optional in-process instrumentation. No Intent interface.
    byte[] scannedFixture;
    private long scanId;
    private boolean aside;
    private long recording;

    static final class Http {
        static final OkHttpClient client = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(5, TimeUnit.SECONDS).readTimeout(7, TimeUnit.SECONDS)
            .pingInterval(8, TimeUnit.SECONDS).build();
    }

    @Override protected void attachBaseContext(Context context) {
        Configuration now = context.getResources().getConfiguration();
        Configuration own = new Configuration();
        // Keep controls at least a 320 dp layout. Give the rest of the
        // requested increase to wrapping text via BloodView's TEXT_SCALE.
        float zoom = Math.min(now.fontScale, Math.max(1f, now.smallestScreenWidthDp / 320f));
        own.fontScale = now.fontScale / zoom;
        own.densityDpi = Math.round(now.densityDpi * zoom);
        super.attachBaseContext(context);
        applyOverrideConfiguration(own);
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            Os.setenv("BLOOD_PIPELINE_CACHE", new File(getCodeCacheDir(), "pipelines").getPath(), true);
        } catch (ErrnoException ignored) {}
        boolean vulkan = Build.TEST && getIntent().getBooleanExtra("vulkan", false);
        options = (Build.TEST ? 1 : 0) | (vulkan ? 2 : 0)
                | (Build.TEST && getIntent().getBooleanExtra("timing",false) ? 4 : 0);
        current = this;
        System.loadLibrary("peek");
        getWindow().setDecorFitsSystemWindows(false);
        density = getResources().getDisplayMetrics().density;
        view = new BloodView(this, BloodView.Blending.SRGB,
                vulkan ? BloodView.SurfaceMode.OPAQUE : BloodView.SurfaceMode.TRANSLUCENT);
        view.setDarkStatusBarIcons(false);
        FrameLayout root = new FrameLayout(this) {
            @Override public boolean dispatchKeyEventPreIme(KeyEvent e) {
                // BloodView uses Tab for focus before Activity.dispatchKeyEvent.
                // Let it navigate normally in forms and in the native editor.
                if (e.getKeyCode() == KeyEvent.KEYCODE_TAB && forwardKey(e)) return true;
                return super.dispatchKeyEventPreIme(e);
            }
        };
        if (!vulkan) {
            ((SurfaceView)view.getChildAt(0)).setZOrderOnTop(true);
            display = new Display();
            root.addView(display);
        }
        root.addView(view);
        setContentView(root);
        root.addOnLayoutChangeListener((v,l,t,r,b,pl,pt,pr,pb) -> pages.resize(aside));
        Intent launch = getIntent();
        view.post(() -> intent(launch));
    }

    private void intent(Intent intent) {
        String action = intent.getAction();
        if (action == null) return;
        String value = switch (action) {
            case Intent.ACTION_VIEW -> intent.getDataString();
            case Intent.ACTION_SEND -> "text/plain".equals(intent.getType()) ? intent.getStringExtra(Intent.EXTRA_TEXT) : null;
            case "dev.peek.blood.FAVORITE" -> "?favorite";
            case "dev.peek.blood.A" -> "?shortcut=a";
            case "dev.peek.blood.B" -> "?shortcut=b";
            case "dev.peek.blood.UPDATES" -> "?updates";
            default -> null;
        };
        if (value != null && value.length() <= 8192)
            event(0,Intent.ACTION_VIEW.equals(action) ? 50 : Intent.ACTION_SEND.equals(action) ? 51 : 52,value.getBytes(UTF_8));
        setIntent(new Intent(Intent.ACTION_MAIN));
    }

    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); intent(intent); }
    @Override public void onRequestPermissionsResult(int id,String[] permissions,int[] results) {
        if (id == QrOverlay.PERMISSION_REQUEST && scan != null) scan.onPermissionResult(results);
        else if (id == Updates.NOTIFY_REQUEST) feed.permission();
        else super.onRequestPermissionsResult(id,permissions,results);
    }
    @Override protected void onActivityResult(int id,int result,Intent data) {
        if (id == PluginWebView.FILE_REQUEST) pages.chosen(result,data);
        else super.onActivityResult(id,result,data);
    }

    @Override protected void onResume() { super.onResume(); if (scan != null) scan.onVisible(true); view.postEvent(20, null); }
    @Override protected void onPause() { if (scan != null) scan.onVisible(false); view.postEvent(21, null); super.onPause(); }
    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused && view != null) view.postEvent(22, null);
    }
    @Override protected void onDestroy() {
        if (current == this) current = null;
        if (scan != null) scan.stop();
        pages.close(0);
        requests.close();
        feed.close();
        super.onDestroy();
    }

    static ByteBuffer buffer(int n) { return ByteBuffer.allocate(n).order(ByteOrder.LITTLE_ENDIAN); }
    void event(long id, int kind, byte[] bytes) {
        if (kind < 30 && generation != id && kind != 5) return;
        ByteBuffer b = buffer(8 + (bytes == null ? 0 : bytes.length)).putLong(id);
        if (bytes != null) b.put(bytes);
        view.postEvent(kind, b.array());
    }

    private static String text(byte[] b) { return b == null ? "" : new String(b, UTF_8); }

    private static Request request(byte[] address, byte[] origin) {
        String url = text(address);
        if (Build.TEST) url = url.replaceFirst("^(?:wss|https)://peek\\.test:1932([12])/", "http://127.0.0.1:1932$1/");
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
                    if (data.size() > 9 && data.getByte(0) == 3) {
                        audio.play(data.toByteArray());
                        return;
                    }
                    ByteBuffer b = buffer(data.size() + 8).putLong(id);
                    data.copyInto(0, b.array(), 8, data.size());
                    view.postEvent(4, b.array());
                }
                @Override public void onClosing(WebSocket ws, int code, String reason) {
                    audio.setEnabled(false);
                    ws.close(1000, null);
                    event(id, 3, buffer(4).putInt(code).array());
                }
                @Override public void onFailure(WebSocket ws, Throwable t, Response r) {
                    audio.setEnabled(false);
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
        audio.setEnabled(false);
        if (socket != null) socket.close(1000, null);
        socket = null;
    }

    byte[] read(byte[] name) {
        if (text(name).startsWith(":date:")) {
            try {
                var date = new java.util.Date(Long.parseLong(text(name).substring(6)));
                return java.text.DateFormat.getDateTimeInstance(3,3).format(date).getBytes(UTF_8);
            } catch (RuntimeException e) { return new byte[0]; }
        }
        var prefs = getPreferences(0);
        return ("*".equals(text(name)) ? new JSONObject(prefs.getAll()).toString() : prefs.getString(text(name), "")).getBytes(UTF_8);
    }

    private void camera(long id) {
        scanId = id;
        if (scan != null) scan.stop();
        ((SurfaceView)view.getChildAt(0)).setZOrderOnTop(id == 0 && display != null);
        scan = null;
        if (id == 0) return;
        if (Build.TEST && scannedFixture != null) {
            event(id,38,scannedFixture);
            scannedFixture = null;
            return;
        }
        scan = new QrOverlay(this,(kind,obj) -> {
            if (id == scanId) event(id,38,obj.toString().getBytes(UTF_8));
        });
        scan.start();
    }

    private void copy(long id, String body) {
        try {
            getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Peek",body));
            event(id,35,new byte[]{1});
        } catch (RuntimeException failed) { event(id,35,null); }
    }

    private void full(long id, boolean on) {
        var controller = getWindow().getInsetsController();
        if (controller == null) return;
        controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        if (on) controller.hide(WindowInsets.Type.systemBars()); else controller.show(WindowInsets.Type.systemBars());
        event(id,41,(on ? "1" : "0").getBytes(UTF_8));
    }

    private void details(long id) {
        try {
            var display = getResources().getDisplayMetrics();
            var stamp = java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss",java.util.Locale.ROOT);
            event(id,37,new JSONObject().put("utc",java.time.Instant.now().toString())
                .put("stamp",stamp.format(java.time.LocalDateTime.now())).put("width",display.widthPixels)
                .put("height",display.heightPixels).put("scale",display.density).toString().getBytes(UTF_8));
        } catch (org.json.JSONException ignored) {}
    }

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
            case 24 -> ui.post(() -> { covered = at != 0; if (covered) captured = false; });
            case 25 -> ui.post(() -> {
                if (display != null && generation == id) {
                    display.shape = (int)at;
                    display.invalidate();
                }
            });
            case 26 -> ui.post(() -> controls = at*density);
            case 27 -> { if (Build.TEST) Log.i("Peek","first microseconds " + text(data)); }
            case 28 -> audio.setEnabled(at != 0);
            case 29 -> audio.setVolume((int)at);
            case 30 -> requests.start(id,at,text(data));
            case 31 -> getPreferences(0).edit().remove(text(data)).apply();
            case 32 -> ui.postAtTime(() -> event(id,32,null),at);
            case 33 -> {
                byte[] random = new byte[(int)at];
                new java.security.SecureRandom().nextBytes(random);
                StringBuilder hex = new StringBuilder();
                for (byte b : random) hex.append(Integer.toHexString((b & 255) + 256).substring(1));
                event(id,33,hex.toString().getBytes(UTF_8));
            }
            case 34 -> requests.abort(id);
            case 35 -> ui.post(() -> copy(id,text(data)));
            case 36 -> Downloads.inBackground(this,() -> Downloads.save(this,text(data),new java.io.ByteArrayInputStream(extra),extra.length));
            case 37 -> details(id);
            case 38,39 -> ui.post(() -> camera(id));
            case 40 -> ui.post(() -> startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.parse("package:" + getPackageName()))));
            case 41 -> ui.post(() -> full(id,at != 0));
            case 42 -> ui.post(() -> feed.call(id,text(data)));
            case 43 -> ui.post(() -> recording = id);
            case 44 -> new Thread(() -> event(id,44,QrImage.render(text(data))),"Pair QR").start();
            case 45 -> ui.post(() -> pages.open(id,text(data)));
            case 46 -> ui.post(() -> pages.post(id,text(data)));
            case 47 -> ui.post(() -> pages.close(id));
            case 60,61,62,63,64 -> tiles.io(kind,id,data,extra);
            case 67 -> tiles.stop();
            case 68 -> ui.postAtTime(() -> event(id,68,null),at);
            case 48 -> ui.post(() -> { aside = at != 0; pages.resize(aside); });
            case 49 -> ui.post(this::recreate);
            case 58 -> ui.post(() -> {
                try { startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(text(data))).addCategory(Intent.CATEGORY_BROWSABLE)); }
                catch (android.content.ActivityNotFoundException ignored) {}
            });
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

    void decoded(long id, int error) { event(id, id == 0 ? 57 : 23, new byte[]{(byte)error}); }

    boolean present(ByteBuffer bytes, int w, int h) { return display.publish(bytes, w, h); }

    private final class Display extends View {
        final Paint filter = new Paint(Paint.FILTER_BITMAP_FLAG);
        final Paint pointer = new Paint(Paint.ANTI_ALIAS_FLAG);
        final RectF dest = new RectF();
        float px, py;
        int shape;
        // The two paths and hotspots used by client/src/touch.ts.
        final Path arrow = new Path(), beam = new Path();
        {
            arrow.moveTo(0,0); arrow.lineTo(0,17); arrow.lineTo(4.5f,12.8f);
            arrow.lineTo(7.4f,19.5f); arrow.lineTo(10,18.4f); arrow.lineTo(7.2f,11.8f);
            arrow.lineTo(13,11.8f); arrow.close();
            beam.moveTo(-3,-9); beam.lineTo(3,-9); beam.moveTo(0,-9); beam.lineTo(0,9);
            beam.moveTo(-3,9); beam.lineTo(3,9);
            pointer.setStrokeCap(Paint.Cap.ROUND);
            pointer.setStrokeJoin(Paint.Join.ROUND);
        }
        void cursor(Canvas canvas) {
            if (shape == 2) return;
            canvas.save();
            canvas.translate(px,py);
            canvas.scale(density,density);
            if (shape == 0) canvas.translate(1,1);
            pointer.setStyle(shape == 1 ? Paint.Style.STROKE : Paint.Style.FILL);
            pointer.setColor(shape == 1 ? Color.BLACK : Color.WHITE);
            pointer.setStrokeWidth(3.2f);
            canvas.drawPath(shape == 1 ? beam : arrow,pointer);
            pointer.setStyle(Paint.Style.STROKE);
            pointer.setColor(shape == 1 ? Color.WHITE : Color.BLACK);
            pointer.setStrokeWidth(shape == 1 ? 1.4f : 1.2f);
            canvas.drawPath(shape == 1 ? beam : arrow,pointer);
            canvas.restore();
        }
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
        synchronized void clear() { epoch++; shape = 0; front = pending = spare = null; first = false; invalidate(); }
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
            cursor(canvas);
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
            captured = !covered && e.getY() >= stage.top + controls && stage.contains(e.getX(), e.getY());
        }
        if (!captured) return super.dispatchTouchEvent(e);
        if (a == MotionEvent.ACTION_CANCEL) motion(3, 0, 0, 0);
        else for (int i = 0; i < e.getPointerCount(); i++) {
            if (a != MotionEvent.ACTION_MOVE && i != e.getActionIndex()) continue;
            boolean mouse = e.getToolType(i) == MotionEvent.TOOL_TYPE_MOUSE;
            int kind = mouse ? 5 : a == MotionEvent.ACTION_MOVE ? 1 :
                    a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_POINTER_UP ? 2 : 0;
            int buttons = e.getButtonState();
            // A touch-class mouse can omit the button mask on down and drag.
            if (mouse && buttons == 0 && (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_MOVE))
                buttons = MotionEvent.BUTTON_PRIMARY;
            motion(kind, mouse ? buttons : e.getPointerId(i),
                    (e.getX(i)-stage.left)/density, (e.getY(i)-stage.top)/density);
        }
        if (a == MotionEvent.ACTION_CANCEL || a == MotionEvent.ACTION_UP) captured = false;
        return true;
    }

    @Override public boolean dispatchGenericMotionEvent(MotionEvent e) {
        if (covered || !stage.contains(e.getX(), e.getY())) return super.dispatchGenericMotionEvent(e);
        if (e.getActionMasked() == MotionEvent.ACTION_SCROLL)
            motion(4, 0, e.getAxisValue(MotionEvent.AXIS_HSCROLL)*40, -e.getAxisValue(MotionEvent.AXIS_VSCROLL)*40);
        else if (e.getActionMasked() == MotionEvent.ACTION_HOVER_MOVE)
            motion(5, e.getButtonState(), (e.getX()-stage.left)/density, (e.getY()-stage.top)/density);
        else return super.dispatchGenericMotionEvent(e);
        return true;
    }

    @Override public boolean dispatchKeyEvent(KeyEvent e) {
        return forwardKey(e) || super.dispatchKeyEvent(e);
    }

    private boolean forwardKey(KeyEvent e) {
        if ((recording != 0 || (!covered && !stage.isEmpty())) && !(getCurrentFocus() instanceof EditText) && !e.isSystem() &&
                e.getKeyCode() != KeyEvent.KEYCODE_BACK && e.getAction() != KeyEvent.ACTION_MULTIPLE) {
            if (recording != 0) {
                if (e.getAction() == KeyEvent.ACTION_DOWN)
                    event(recording,56,buffer(8).putInt(e.getKeyCode()).putInt(e.getMetaState()).array());
                return true;
            }
            event(generation, e.getAction() == KeyEvent.ACTION_DOWN ? 16 : 17,
                    buffer(12).putInt(e.getKeyCode()).putInt(e.getMetaState()).putInt(e.getRepeatCount()).array());
            return true;
        }
        return false;
    }
}
