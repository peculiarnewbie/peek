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
import java.util.List;
import java.util.function.BiConsumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Retained desktop surface drawn behind Peach's UI layer, clipped to the stage rect. */
public final class Pixels extends View implements StreamTransport.Listener {
    private final BiConsumer<String, Object> emit;
    private final Paint filter = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Paint exact = new Paint();
    private final Paint solid = new Paint();
    private final Rect tile = new Rect();
    private final Rect srcRect = new Rect();
    private final RectF position = new RectF();
    private final RectF clip = new RectF();
    private Bitmap pixels;
    private Canvas buffer;
    private Bitmap atlas;
    private Canvas atlasCanvas;
    private Bitmap paletteTile;
    private final int[] paletteArgb = new int[64 * 64];
    private final int[] paletteColors = new int[128];
    private StreamTransport.Stream stream;
    private boolean first;
    /** Which of transport.ts's connections `stream` is. */
    private int id;
    private Bitmap moved;
    private JSONArray frames = new JSONArray();
    /** How many times this connection's frames were told of. */
    private int told;
    private final Runnable tellFrames = this::tellFrames;
    private static final String[] OPTIONS = {"q", "scale", "auto", "fps", "mon", "soft", "lossless", "vis",
        "copy", "strip", "pal", "cache", "webp", "vid", "stat"};

    public Pixels(Context context, BiConsumer<String, Object> emit) {
        super(context);
        this.emit = emit;
        setBackgroundColor(0xff0d0d0d);
    }

    public void open(JSONObject args) throws JSONException {
        if (stream != null) stream.stop();
        stream = null;
        // Reconnecting keeps the last picture until the first new frame; "close" lets go of it.
        id = args.getInt("n");
        forgetFrames();
        String raw = args.getString("base");
        URI uri;
        try { uri = URI.create(raw); }
        catch (IllegalArgumentException e) { uri = null; }
        if (!Routes.machine(uri)) {
            onClosed(0, "address");
            return;
        }
        String base = Routes.rewriteUrl(raw);
        String token = args.getString("token");
        StringBuilder query = new StringBuilder();
        for (String key : OPTIONS) {
            Object value = args.get(key);
            query.append('&').append(key).append('=').append(value instanceof Boolean on ? (on ? "1" : "0") : value);
        }
        if (!query.toString().matches("[\\w&=.-]+")) throw new JSONException("options");
        stream = new StreamTransport.Stream(this);
        stream.open(base, token, query.toString());
        first = true;
        Log.i("Peek", "open");
    }

    public void send(JSONObject data) {
        if (stream != null) stream.send(data);
    }

    public void sendImage(byte[] png) {
        if (stream != null) stream.sendImage(png);
    }

    public void stop() {
        if (stream != null) stream.stop();
        stream = null;
        forgetFrames();
        buffer = null;
        pixels = null;
        moved = null;
        dropAtlas();
        if (paletteTile != null) {
            paletteTile.recycle();
            paletteTile = null;
        }
        position.setEmpty();
        clip.setEmpty();
        invalidate();
    }

    private void dropAtlas() {
        atlasCanvas = null;
        if (atlas != null) {
            atlas.recycle();
            atlas = null;
        }
    }

    private void applyCacheHits(Frame.Cache cache, int w, int h) {
        if (cache.hits.length == 0) return;
        if (atlas == null) throw new IllegalStateException("tile atlas unavailable");
        int tilePx = cache.halfTile ? 32 : 64;
        int cols = (w + tilePx - 1) / tilePx;
        for (Frame.CacheOp op : cache.hits) {
            int tx = op.tile % cols;
            int ty = op.tile / cols;
            int dx = tx * tilePx;
            int dy = ty * tilePx;
            int bw = Math.min(tilePx, w - dx);
            int bh = Math.min(tilePx, h - dy);
            if (bw <= 0 || bh <= 0) continue;
            int sx = (op.slot & 31) * 64;
            int sy = (op.slot >>> 5) * 64;
            srcRect.set(sx, sy, sx + bw, sy + bh);
            tile.set(dx, dy, dx + bw, dy + bh);
            buffer.drawBitmap(atlas, srcRect, tile, exact);
        }
    }

    private void applyCachePuts(Frame.Cache cache, int w, int h) {
        if (cache.puts.length == 0) return;
        if (atlas == null) {
            atlas = Bitmap.createBitmap(2048, 2048, Bitmap.Config.ARGB_8888);
            atlasCanvas = new Canvas(atlas);
        }
        int tilePx = cache.halfTile ? 32 : 64;
        int cols = (w + tilePx - 1) / tilePx;
        for (Frame.CacheOp op : cache.puts) {
            int tx = op.tile % cols;
            int ty = op.tile / cols;
            int dx = tx * tilePx;
            int dy = ty * tilePx;
            int bw = Math.min(tilePx, w - dx);
            int bh = Math.min(tilePx, h - dy);
            if (bw <= 0 || bh <= 0) continue;
            int sx = (op.slot & 31) * 64;
            int sy = (op.slot >>> 5) * 64;
            srcRect.set(dx, dy, dx + bw, dy + bh);
            tile.set(sx, sy, sx + bw, sy + bh);
            atlasCanvas.drawBitmap(pixels, srcRect, tile, exact);
        }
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

    private void tell(String type, Object... pairs) {
        try {
            JSONObject data = new JSONObject().put("n", id).put("t", type);
            for (int i = 0; i < pairs.length; i += 2) data.put((String) pairs[i], pairs[i + 1]);
            emit.accept("screen", data);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    @Override public void onOpen() { tell("open"); }
    @Override public void onMessage(JSONObject message, int bytes) {
        tellFrames(); // In the order they came.
        tell("message", "m", message, "bytes", bytes);
    }
    @Override public void onImage(byte[] png) {
        try {
            ClipImages.copy(getContext(), png);
        } catch (java.io.IOException e) {
            Log.w("Peek", "clipboard image: " + e);
        }
    }
    @Override public void onClosed(int code, String why) { tell("closed", "code", code, "why", why); }
    @Override public void onBadFrame(String why) { tell("bad", "why", why); }

    private void tellFrames() {
        removeCallbacks(tellFrames);
        if (frames.length() == 0 || pixels == null) return;
        tell("frames", "w", pixels.getWidth(), "h", pixels.getHeight(), "list", frames);
        frames = new JSONArray();
        told++;
    }

    private void forgetFrames() {
        removeCallbacks(tellFrames);
        frames = new JSONArray();
        told = 0;
    }

    /** Through a bitmap between: the two places may overlap. */
    private void move(Frame.Copy c) {
        if (c.w == 0 || c.h == 0 || (c.fromX == c.x && c.fromY == c.y)) return;
        if (moved == null || moved.getWidth() < c.w || moved.getHeight() < c.h)
            moved = Bitmap.createBitmap(pixels.getWidth(), pixels.getHeight(), Bitmap.Config.ARGB_8888);
        Rect here = new Rect(0, 0, c.w, c.h);
        new Canvas(moved).drawBitmap(pixels, new Rect(c.fromX, c.fromY, c.fromX + c.w, c.fromY + c.h), here, exact);
        buffer.drawBitmap(moved, here, new Rect(c.x, c.y, c.x + c.w, c.y + c.h), exact);
    }

    @Override public void onFrame(Frame frame, Bitmap[] tiles, byte[][] palettes, int bytes, double decodeMs) {
        boolean resized = pixels == null || pixels.getWidth() != frame.width || pixels.getHeight() != frame.height;
        if (resized) {
            pixels = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888);
            buffer = new Canvas(pixels);
            moved = null;
        }
        for (Frame.Copy copy : frame.copies) move(copy);
        if (frame.cache != null) {
            if (frame.cache.reset) dropAtlas();
            applyCacheHits(frame.cache, frame.width, frame.height);
        }
        int stretch = 0;
        for (int i = 0; i < frame.parts.length; i++) {
            Frame.Part p = frame.parts[i];
            if (p.format == Wire.FMT_PALETTE && palettes[i] != null) {
                if (paletteTile == null) paletteTile = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888);
                PaletteDecoder.decode(palettes[i], frame.width, frame.height, paletteArgb, paletteColors,
                        new PaletteDecoder.TileSink() {
                            @Override public void fillSolid(int x, int y, int w, int h, int argb) {
                                solid.setColor(argb);
                                buffer.drawRect(x, y, x + w, y + h, solid);
                            }
                            @Override public void drawTile(int x, int y, int w, int h, int[] argb) {
                                paletteTile.setPixels(argb, 0, w, 0, 0, w, h);
                                srcRect.set(0, 0, w, h);
                                tile.set(x, y, x + w, y + h);
                                buffer.drawBitmap(paletteTile, srcRect, tile, exact);
                            }
                        });
            } else if (tiles[i] != null) {
                tile.set(p.x, p.y, p.x + p.w, p.y + p.h);
                buffer.drawBitmap(tiles[i], null, tile, filter);
                stretch = Math.max(stretch, Math.round(p.w / (float) tiles[i].getWidth()));
                tiles[i].recycle();
            }
        }
        if (frame.cache != null) {
            applyCachePuts(frame.cache, frame.width, frame.height);
        }
        boolean news = resized || told == 0;
        frames.put(new JSONArray(List.of(frame.sequence, bytes, frame.parts.length, frame.hostMicros, frame.quality,
                frame.flags, frame.copies.length, stretch, Math.round(decodeMs * 1000))));
        // What the page must act on goes at once, and figures for Stats a few times a second.
        if (news) tellFrames.run();
        else if (frames.length() == 1) postDelayed(tellFrames, 250);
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
