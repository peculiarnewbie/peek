package dev.peek.android;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;

/** A retained desktop. Damage updates change only their rectangles. */
final class Desktop extends View {
    private final Viewer viewer;
    private final int slop;
    private final Paint filter = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Rect tile = new Rect();
    private final RectF screen = new RectF();
    private Bitmap pixels;
    private Canvas backing;
    private float zoom = 1, panX, panY;
    private float startX, startY, lastX, lastY, span;
    private boolean multi, moving, held, consumed, showFrame = true;
    private final Runnable longPress = this::rightClick;

    Desktop(Viewer viewer) {
        super(viewer.ui.activity);
        this.viewer = viewer;
        slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
        setBackgroundColor(0xff080909);
        setContentDescription("Remote desktop");
        setFocusable(true);
    }

    void compose(Frame frame, Bitmap[] images) {
        if (pixels == null || pixels.getWidth() != frame.width || pixels.getHeight() != frame.height) {
            pixels = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888);
            backing = new Canvas(pixels);
            position();
        }
        for (int i = 0; i < images.length; i++) {
            Frame.Part p = frame.parts[i];
            tile.set(p.x, p.y, p.x + p.w, p.y + p.h);
            backing.drawBitmap(images[i], null, tile, filter);
            images[i].recycle();
        }
        invalidate();
    }

    void clear() {
        cancelGesture();
        pixels = null;
        backing = null;
        showFrame = true;
        screen.setEmpty();
        invalidate();
    }

    @Override protected void onDraw(Canvas c) {
        if (pixels == null) return;
        c.drawBitmap(pixels, null, screen, filter);
        if (showFrame) {
            showFrame = false;
            android.util.Log.i("PeekNative", "frame " + System.currentTimeMillis() + " "
                    + pixels.getWidth() + "x" + pixels.getHeight());
        }
    }

    @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        position();
        viewer.updateScale();
    }

    private void position() {
        if (pixels == null) return;
        float fit = Math.min((float) getWidth() / pixels.getWidth(), (float) getHeight() / pixels.getHeight());
        float w = pixels.getWidth() * fit * zoom, h = pixels.getHeight() * fit * zoom;
        float boundX = Math.max(0, (w - getWidth()) / 2), boundY = Math.max(0, (h - getHeight()) / 2);
        panX = clamp(panX, -boundX, boundX);
        panY = clamp(panY, -boundY, boundY);
        float left = (getWidth() - w) / 2 + panX, top = (getHeight() - h) / 2 + panY;
        screen.set(left, top, left + w, top + h);
        invalidate();
    }

    private static float clamp(float v, float low, float high) { return Math.max(low, Math.min(v, high)); }

    float zoom() { return zoom; }
    void fit() {
        zoom = 1;
        panX = panY = 0;
        position();
        viewer.updateScale();
    }

    private double x(float px) { return clamp((px - screen.left) / screen.width(), 0, 1); }
    private double y(float py) { return clamp((py - screen.top) / screen.height(), 0, 1); }

    private void button(int b, boolean down, float px, float py) {
        viewer.input("b", "b", b, "d", down ? 1 : 0, "x", x(px), "y", y(py));
    }

    private void rightClick() {
        if (moving || multi || consumed || !viewer.control() || !screen.contains(startX, startY)) return;
        consumed = true;
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
        button(2, true, startX, startY);
        button(2, false, startX, startY);
    }

    void cancelGesture() {
        removeCallbacks(longPress);
        if (held) viewer.input("rel");
        held = false;
        consumed = true;
    }

    private void twoFingers(MotionEvent event, boolean begin) {
        float midX = (event.getX(0) + event.getX(1)) / 2, midY = (event.getY(0) + event.getY(1)) / 2;
        float distance = (float) Math.hypot(event.getX(1) - event.getX(0), event.getY(1) - event.getY(0));
        if (!begin && span > 0) {
            float oldZoom = zoom;
            zoom = clamp(zoom * distance / span, 1, 6);
            float ratio = zoom / oldZoom;
            panX = midX - getWidth() / 2f - (lastX - getWidth() / 2f - panX) * ratio;
            panY = midY - getHeight() / 2f - (lastY - getHeight() / 2f - panY) * ratio;
            if (viewer.control() && zoom < 1.05f && oldZoom < 1.05f) {
                int dx = Math.round((lastX - midX) * 2), dy = Math.round((midY - lastY) * 2);
                if (dy != 0 || dx != 0) viewer.input("w", "dx", dx, "dy", dy);
            }
            position();
        }
        lastX = midX;
        lastY = midY;
        span = distance;
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        if (pixels == null || screen.isEmpty()) return false;
        float px = event.getX(), py = event.getY();
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN -> {
                multi = moving = held = consumed = false;
                startX = lastX = px;
                startY = lastY = py;
                if (viewer.control()) postDelayed(longPress, ViewConfiguration.getLongPressTimeout());
            }
            case MotionEvent.ACTION_POINTER_DOWN -> {
                cancelGesture();
                multi = true;
                twoFingers(event, true);
            }
            case MotionEvent.ACTION_MOVE -> {
                if (multi && event.getPointerCount() >= 2) twoFingers(event, false);
                else if (!consumed && !multi) {
                    if (!moving && Math.hypot(px - startX, py - startY) <= slop) return true;
                    if (!moving) {
                        moving = true;
                        removeCallbacks(longPress);
                        if (viewer.control() && screen.contains(startX, startY)) {
                            button(0, true, startX, startY);
                            held = true;
                        }
                    }
                    if (held) viewer.input("m", "x", x(px), "y", y(py));
                    else {
                        panX += px - lastX;
                        panY += py - lastY;
                        position();
                    }
                    lastX = px;
                    lastY = py;
                }
            }
            case MotionEvent.ACTION_UP -> {
                removeCallbacks(longPress);
                if (!consumed && !multi && viewer.control()) {
                    if (held) button(0, false, px, py);
                    else if (!moving && screen.contains(px, py)) {
                        button(0, true, px, py);
                        button(0, false, px, py);
                    }
                }
                held = false;
                if (multi) viewer.updateScale();
            }
            case MotionEvent.ACTION_CANCEL -> cancelGesture();
        }
        return true;
    }
}
