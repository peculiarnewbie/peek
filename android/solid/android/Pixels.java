package dev.peek.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.util.Log;
import android.view.View;
import java.net.URI;
import java.util.function.BiConsumer;
import org.json.JSONException;
import org.json.JSONObject;

/** Retained desktop surface drawn behind Peach's UI layer, clipped to the stage rect. */
public final class Pixels extends View implements StreamTransport.Listener {
    private final BiConsumer<String, Object> emit;
    private final Paint filter = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Rect tile = new Rect();
    private final RectF position = new RectF();
    private final RectF clip = new RectF();
    private Bitmap pixels;
    private Canvas buffer;
    private StreamTransport.Stream stream;
    private boolean first;

    public Pixels(Context context, BiConsumer<String, Object> emit) {
        super(context);
        this.emit = emit;
        setBackgroundColor(0xff0d0d0d);
    }

    public void open(JSONObject args) throws JSONException {
        stop();
        String raw = args.getString("base");
        URI uri;
        try { uri = URI.create(raw); }
        catch (IllegalArgumentException e) { throw new JSONException("host"); }
        if (!Routes.machine(uri)) throw new JSONException("host");
        String base = Routes.rewriteUrl(raw);
        String token = args.getString("token");
        stream = new StreamTransport.Stream(this);
        stream.open(
                base,
                token,
                args.optInt("scale", 2),
                args.optBoolean("auto", true),
                args.optString("q", "balanced"),
                args.optInt("fps", 30),
                args.optBoolean("soft", false),
                args.optBoolean("lossless", true),
                args.optInt("mon", 0),
                args.optBoolean("copy", true),
                args.optBoolean("stat", false)
        );
        setVisibility(VISIBLE);
        first = true;
        Log.i("Peek", "open");
    }

    public void send(JSONObject data) {
        if (stream != null) stream.send(data);
    }

    public void stop() {
        if (stream != null) stream.stop();
        stream = null;
        buffer = null;
        pixels = null;
        position.setEmpty();
        clip.setEmpty();
        invalidate();
    }

    public void place(JSONObject area) throws JSONException {
        double vp = area.optDouble("viewport", 0);
        if (vp <= 0 || getWidth() <= 0) return;
        float k = getWidth() / (float) vp;
        float insetLeft = (float) area.optDouble("insetLeft", 0) * k;
        float insetTop = (float) area.optDouble("insetTop", 0) * k;
        float x = insetLeft + (float) area.getDouble("left") * k;
        float y = insetTop + (float) area.getDouble("top") * k;
        float w = (float) area.getDouble("width") * k;
        float h = (float) area.getDouble("height") * k;
        position.set(x, y, x + w, y + h);
        float clipBottom = area.has("clipBottom") ? (float) area.getDouble("clipBottom") * k : getHeight();
        clip.set(insetLeft, insetTop, getWidth(), Math.min(getHeight(), clipBottom));
        invalidate();
    }

    @Override public void onMessage(String type, JSONObject message) {
        switch (type) {
            case "hello", "clip", "cursor", "blocked", "sas" -> emit.accept(type, message);
        }
    }

    @Override public void onDisconnected(String reason) {
        stop();
        try {
            emit.accept("error", new JSONObject().put("message", reason));
        } catch (JSONException ignored) {}
    }

    @Override public void onFrame(Frame frame, Bitmap[] tiles, int bytes, double decodeMs) {
        if (pixels == null || pixels.getWidth() != frame.width || pixels.getHeight() != frame.height) {
            pixels = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888);
            buffer = new Canvas(pixels);
        }
        for (int i = 0; i < tiles.length; i++) {
            Frame.Part p = frame.parts[i];
            tile.set(p.x, p.y, p.x + p.w, p.y + p.h);
            buffer.drawBitmap(tiles[i], null, tile, filter);
            tiles[i].recycle();
        }
        try {
            emit.accept("frame", new JSONObject()
                    .put("w", frame.width)
                    .put("h", frame.height)
                    .put("bytes", bytes)
                    .put("tiles", tiles.length)
                    .put("decodeMs", decodeMs));
        } catch (JSONException ignored) {}
        invalidate();
    }

    @Override protected void onDraw(Canvas c) {
        if (pixels == null || position.isEmpty()) return;
        c.save();
        if (!clip.isEmpty()) c.clipRect(clip);
        c.drawBitmap(pixels, null, position, filter);
        c.restore();
        if (first) {
            Log.i("Peek", "frame " + pixels.getWidth() + "x" + pixels.getHeight());
            first = false;
        }
    }
}
