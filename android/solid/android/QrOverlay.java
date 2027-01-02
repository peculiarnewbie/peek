package dev.peek.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Log;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.List;
import java.util.function.BiConsumer;
import org.json.JSONException;
import org.json.JSONObject;

/** The camera over the page, looking for a pairing code. Nothing of it is loaded before it is opened. */
public final class QrOverlay {
    public static final int PERMISSION_REQUEST = 42;
    // Every camera that can preview and be read at once has this size.
    private static final int WIDTH = 1280, HEIGHT = 720;

    private final Activity activity;
    private final BiConsumer<String, Object> emit;
    private boolean active;
    private FrameLayout overlay;
    private TextureView preview;
    private TextView label;
    private Lens lens;
    /** How far the sensor is turned from the phone, in degrees. */
    private int sensor = 90;

    public QrOverlay(Activity activity, BiConsumer<String, Object> emit) {
        this.activity = activity;
        this.emit = emit;
    }

    public void start() {
        if (active) return;
        active = true;
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) mount();
        else activity.requestPermissions(new String[]{Manifest.permission.CAMERA}, PERMISSION_REQUEST);
    }

    public void onPermissionResult(int[] results) {
        if (!active) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) mount();
        else {
            tell("refused", "message", "Peek may not use the camera. Allow it in Android's settings, or enter the name and code instead.");
            stop();
        }
    }

    /** Android takes the camera away in the background. */
    public void onVisible(boolean visible) {
        if (visible) open();
        else release();
    }

    public void note(String text) {
        if (label != null) label.setText(text);
    }

    private void mount() {
        if (overlay != null) return;
        float d = activity.getResources().getDisplayMetrics().density;
        overlay = new FrameLayout(activity);
        overlay.setBackgroundColor(0xff000000);
        overlay.setClickable(true); // Nothing under it can be tapped.

        preview = new TextureView(activity);
        overlay.addView(preview, new FrameLayout.LayoutParams(-1, -1));

        overlay.addView(new Aim(activity, d), new FrameLayout.LayoutParams(-1, -1));

        // As #qrscan in the shared stylesheet, which this covers.
        label = new TextView(activity);
        label.setText("Point the camera at the QR code that peek pair shows.");
        label.setTextColor(0xfff0efec);
        label.setTextSize(14);
        label.setLineSpacing(0, 1.25f);
        label.setGravity(Gravity.CENTER);
        label.setBackground(rounded(0x99000000, 10 * d));
        label.setPadding(Math.round(12 * d), Math.round(8 * d), Math.round(12 * d), Math.round(8 * d));

        TextView cancel = new TextView(activity);
        cancel.setText("Cancel");
        cancel.setTextColor(0xfff0efec);
        cancel.setTextSize(14);
        cancel.setTypeface(Typeface.create(Typeface.DEFAULT, 600, false));
        cancel.setGravity(Gravity.CENTER);
        cancel.setBackground(rounded(0xff2c2c2a, 8 * d));
        cancel.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(view, info);
                info.setClassName("android.widget.Button");
            }
        });
        cancel.setOnClickListener(v -> {
            tell("cancel", null, null);
            stop();
        });

        LinearLayout foot = new LinearLayout(activity);
        foot.setOrientation(LinearLayout.VERTICAL);
        foot.setGravity(Gravity.CENTER_HORIZONTAL);
        foot.addView(label, new LinearLayout.LayoutParams(-2, -2));
        int wide = Math.min(activity.getResources().getDisplayMetrics().widthPixels - Math.round(32 * d), Math.round(420 * d));
        LinearLayout.LayoutParams button = new LinearLayout.LayoutParams(wide, Math.round(40 * d));
        button.topMargin = Math.round(14 * d);
        foot.addView(cancel, button);
        FrameLayout.LayoutParams bottom = new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM);
        WindowInsets insets = activity.getWindow().getDecorView().getRootWindowInsets();
        int bar = insets == null ? 0 : insets.getInsets(WindowInsets.Type.systemBars()).bottom;
        bottom.leftMargin = bottom.rightMargin = Math.round(16 * d);
        bottom.bottomMargin = bar + Math.round(24 * d);
        overlay.addView(foot, bottom);

        preview.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int w, int h) { open(); }
            @Override public void onSurfaceTextureSizeChanged(SurfaceTexture texture, int w, int h) { shape(); }
            @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) { release(); return true; }
            @Override public void onSurfaceTextureUpdated(SurfaceTexture texture) {}
        });
        ((ViewGroup) activity.findViewById(android.R.id.content)).addView(overlay, new FrameLayout.LayoutParams(-1, -1));
    }

    private static GradientDrawable rounded(int color, float radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(radius);
        return shape;
    }

    /** The square to hold the code in, with the picture around it darker. */
    private static final class Aim extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path path = new Path();
        private final float d;

        Aim(Context context, float density) {
            super(context);
            d = density;
        }

        @Override protected void onDraw(Canvas canvas) {
            float w = getWidth(), h = getHeight(), half = Math.min(Math.min(w * .64f, h * .5f), 280 * d) / 2;
            RectF square = new RectF(w / 2 - half, h * .42f - half, w / 2 + half, h * .42f + half);
            path.reset();
            path.setFillType(Path.FillType.EVEN_ODD);
            path.addRect(0, 0, w, h, Path.Direction.CW);
            path.addRoundRect(square, 18 * d, 18 * d, Path.Direction.CW);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0x73000000);
            canvas.drawPath(path, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(2 * d);
            paint.setColor(0xd9ffffff);
            square.inset(d, d);
            canvas.drawRoundRect(square, 17 * d, 17 * d, paint);
        }
    }

    /** Fills the view with the picture, upright and not stretched. */
    private void shape() {
        float w = preview.getWidth(), h = preview.getHeight();
        if (w == 0 || h == 0) return;
        int turns = activity.getDisplay().getRotation();
        // Android stretches the picture, turned as the sensor needs, over the whole view. Most phones
        // have it on its side; a tablet made to be held wide may not.
        boolean onSide = sensor % 180 != 0;
        float pw = onSide ? HEIGHT : WIDTH, ph = onSide ? WIDTH : HEIGHT;
        RectF picture = new RectF((w - pw) / 2, (h - ph) / 2, (w + pw) / 2, (h + ph) / 2);
        Matrix matrix = new Matrix();
        matrix.setRectToRect(new RectF(0, 0, w, h), picture, Matrix.ScaleToFit.FILL);
        matrix.postRotate(-90 * turns, w / 2, h / 2);
        boolean sideways = turns % 2 == 1;
        float scale = Math.max(w / (sideways ? ph : pw), h / (sideways ? pw : ph));
        matrix.postScale(scale, scale, w / 2, h / 2);
        preview.setTransform(matrix);
    }

    private void open() {
        if (!active || lens != null || preview == null || !preview.isAvailable()) return;
        try {
            lens = new Lens(preview.getSurfaceTexture());
            shape();
        } catch (CameraAccessException | RuntimeException e) {
            Log.w("Peek", "camera", e);
            fail("Could not open the camera. Enter the name and code instead.");
        }
    }

    private void release() {
        if (lens != null) lens.close();
        lens = null;
    }

    private void fail(String message) {
        tell("error", "message", message);
        stop();
    }

    public void stop() {
        active = false;
        release();
        if (overlay != null && overlay.getParent() instanceof ViewGroup parent) parent.removeView(overlay);
        overlay = null;
        preview = null;
        label = null;
    }

    private void tell(String kind, String key, String value) {
        try {
            JSONObject data = new JSONObject().put("kind", kind);
            if (key != null) data.put(key, value);
            emit.accept("qr", data);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /** One use of the camera. Everything but its creation and close() is on its own thread. */
    private final class Lens extends CameraDevice.StateCallback {
        private final HandlerThread thread = new HandlerThread("PeekQR");
        private final Handler handler;
        private final ImageReader reader = ImageReader.newInstance(WIDTH, HEIGHT, ImageFormat.YUV_420_888, 2);
        private final QrDecoder decoder = new QrDecoder();
        private final Surface screen;
        private CameraDevice camera;
        private boolean closed, seen;
        private String last;

        @android.annotation.SuppressLint("MissingPermission")
        Lens(SurfaceTexture texture) throws CameraAccessException {
            texture.setDefaultBufferSize(WIDTH, HEIGHT);
            screen = new Surface(texture);
            thread.start();
            handler = new Handler(thread.getLooper());
            reader.setOnImageAvailableListener(this::look, handler);
            try {
                CameraManager manager = (CameraManager) activity.getSystemService(Context.CAMERA_SERVICE);
                String id = back(manager);
                Integer turned = manager.getCameraCharacteristics(id).get(CameraCharacteristics.SENSOR_ORIENTATION);
                sensor = turned == null ? 90 : turned;
                manager.openCamera(id, this, handler);
            } catch (CameraAccessException | RuntimeException e) {
                close();
                throw e;
            }
        }

        private String back(CameraManager manager) throws CameraAccessException {
            String[] ids = manager.getCameraIdList();
            for (String id : ids) {
                Integer facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) return id;
            }
            if (ids.length > 0) return ids[0];
            throw new IllegalStateException("No camera");
        }

        /** The reader's memory may be in use, so it goes on the thread that uses it. */
        void close() {
            handler.post(() -> {
                closed = true;
                if (camera != null) camera.close();
                reader.close();
                screen.release();
                thread.quitSafely();
            });
        }

        private void broken(String why) {
            Log.w("Peek", "camera: " + why);
            activity.runOnUiThread(() -> { if (lens == this) fail("The camera stopped. Enter the name and code instead."); });
        }

        @Override public void onOpened(CameraDevice device) {
            if (closed) { device.close(); return; }
            camera = device;
            try {
                CaptureRequest.Builder request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                request.addTarget(screen);
                request.addTarget(reader.getSurface());
                request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
                device.createCaptureSession(List.of(screen, reader.getSurface()), new CameraCaptureSession.StateCallback() {
                    @Override public void onConfigured(CameraCaptureSession session) {
                        if (closed) return;
                        try { session.setRepeatingRequest(request.build(), null, handler); }
                        catch (CameraAccessException | RuntimeException e) { broken(e.toString()); }
                    }
                    @Override public void onConfigureFailed(CameraCaptureSession session) { broken("configure"); }
                }, handler);
            } catch (CameraAccessException | RuntimeException e) {
                broken(e.toString());
            }
        }

        @Override public void onDisconnected(CameraDevice device) {
            device.close();
            if (!closed) broken("taken by another app");
        }

        @Override public void onError(CameraDevice device, int error) {
            device.close();
            if (!closed) broken("error " + error);
        }

        private void look(ImageReader from) {
            if (closed) return;
            try (Image image = from.acquireLatestImage()) {
                if (image == null) return;
                if (!seen) Log.i("Peek", "camera picture " + image.getWidth() + "x" + image.getHeight());
                seen = true;
                Image.Plane luma = image.getPlanes()[0];
                String text = decoder.read(luma.getBuffer(), luma.getRowStride(), image.getWidth(), image.getHeight());
                // The same code is in every picture while it is in view.
                if (text == null || text.equals(last)) return;
                last = text;
                activity.runOnUiThread(() -> { if (lens == this) tell("code", "url", text); });
            }
        }
    }
}
