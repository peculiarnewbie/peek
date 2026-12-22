package dev.peek.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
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
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;
import com.google.mlkit.vision.barcode.BarcodeScanner;
import com.google.mlkit.vision.barcode.BarcodeScannerOptions;
import com.google.mlkit.vision.barcode.BarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.common.InputImage;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import org.json.JSONException;
import org.json.JSONObject;

/** On-demand Camera2 + Play Services MLKit QR scanner overlay (zero startup cost). */
public final class QrOverlay {
    public static final int PERMISSION_REQUEST = 42;

    private final Activity activity;
    private final BiConsumer<String, Object> emit;
    private FrameLayout overlay;
    private TextureView preview;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private ImageReader reader;
    private HandlerThread thread;
    private Handler handler;
    private BarcodeScanner scanner;
    private final AtomicBoolean busy = new AtomicBoolean(false);
    private boolean active;
    private int sensorOrientation = 90;

    public QrOverlay(Activity activity, BiConsumer<String, Object> emit) {
        this.activity = activity;
        this.emit = emit;
    }

    public void start() {
        if (active) return;
        active = true;
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[]{Manifest.permission.CAMERA}, PERMISSION_REQUEST);
            return;
        }
        mount();
    }

    public void onPermissionResult(int[] results) {
        if (!active) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            mount();
        } else {
            emitQr("error", "Camera permission was denied. Allow camera access or paste the pairing link.");
            stop();
        }
    }

    private void mount() {
        if (!active || overlay != null) return;
        float d = activity.getResources().getDisplayMetrics().density;
        overlay = new FrameLayout(activity);
        overlay.setBackgroundColor(0xff0d0d0d);

        preview = new TextureView(activity);
        overlay.addView(preview, new FrameLayout.LayoutParams(-1, -1));

        TextView label = new TextView(activity);
        label.setText("Point the camera at the peek pair QR code");
        label.setTextColor(Color.WHITE);
        label.setTextSize(15);
        label.setGravity(Gravity.CENTER);
        label.setBackgroundColor(0x99000000);
        int pad = Math.round(14 * d);
        label.setPadding(pad, pad, pad, pad);
        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(-1, -2, Gravity.TOP);
        topLp.topMargin = Math.round(48 * d);
        overlay.addView(label, topLp);

        Button cancel = new Button(activity);
        cancel.setText("Cancel");
        cancel.setOnClickListener(v -> {
            emitQr("cancel", null);
            stop();
        });
        FrameLayout.LayoutParams btnLp = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        btnLp.bottomMargin = Math.round(48 * d);
        overlay.addView(cancel, btnLp);

        ViewGroup content = activity.findViewById(android.R.id.content);
        content.addView(overlay, new FrameLayout.LayoutParams(-1, -1));

        com.google.mlkit.common.sdkinternal.MlKitContext.initializeIfNeeded(activity.getApplicationContext());
        scanner = BarcodeScanning.getClient(new BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE).build());

        if (preview.isAvailable()) openCamera(preview.getSurfaceTexture());
        else preview.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int h) { openCamera(st); }
            @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) {}
            @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) { return true; }
            @Override public void onSurfaceTextureUpdated(SurfaceTexture st) {}
        });
    }

    private void openCamera(SurfaceTexture surfaceTexture) {
        if (!active) return;
        try {
            CameraManager manager = (CameraManager) activity.getSystemService(Context.CAMERA_SERVICE);
            String chosen = null;
            for (String id : manager.getCameraIdList()) {
                CameraCharacteristics c = manager.getCameraCharacteristics(id);
                Integer facing = c.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    chosen = id;
                    Integer orient = c.get(CameraCharacteristics.SENSOR_ORIENTATION);
                    sensorOrientation = orient != null ? orient : 90;
                    break;
                }
            }
            if (chosen == null) {
                emitQr("error", "No back camera is available.");
                stop();
                return;
            }
            thread = new HandlerThread("PeekQR");
            thread.start();
            handler = new Handler(thread.getLooper());
            reader = ImageReader.newInstance(640, 480, ImageFormat.YUV_420_888, 2);
            reader.setOnImageAvailableListener(this::analyze, handler);
            manager.openCamera(chosen, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice dev) {
                    if (!active) { dev.close(); return; }
                    camera = dev;
                    startSession(surfaceTexture);
                }
                @Override public void onDisconnected(CameraDevice dev) { dev.close(); }
                @Override public void onError(CameraDevice dev, int err) {
                    dev.close();
                    activity.runOnUiThread(() -> { emitQr("error", "Could not open camera."); stop(); });
                }
            }, handler);
        } catch (CameraAccessException | SecurityException e) {
            emitQr("error", "Camera access failed.");
            stop();
        }
    }

    private void startSession(SurfaceTexture surfaceTexture) {
        try {
            surfaceTexture.setDefaultBufferSize(1280, 720);
            Surface previewSurface = new Surface(surfaceTexture);
            Surface readerSurface = reader.getSurface();
            CaptureRequest.Builder req = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            req.addTarget(previewSurface);
            req.addTarget(readerSurface);
            req.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            camera.createCaptureSession(List.of(previewSurface, readerSurface), new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession s) {
                    if (!active || camera == null) return;
                    session = s;
                    try { s.setRepeatingRequest(req.build(), null, handler); }
                    catch (CameraAccessException ignored) {}
                }
                @Override public void onConfigureFailed(CameraCaptureSession s) {
                    activity.runOnUiThread(() -> { emitQr("error", "Camera preview failed."); stop(); });
                }
            }, handler);
        } catch (CameraAccessException ignored) {}
    }

    private void analyze(ImageReader r) {
        Image image = r.acquireLatestImage();
        if (image == null) return;
        if (!active || !busy.compareAndSet(false, true)) {
            image.close();
            return;
        }
        try {
            InputImage input = InputImage.fromMediaImage(image, sensorOrientation);
            scanner.process(input)
                    .addOnSuccessListener(codes -> {
                        for (Barcode b : codes) {
                            String raw = b.getRawValue();
                            if (raw != null && !raw.isEmpty()) {
                                activity.runOnUiThread(() -> emitQr("code", raw));
                                break;
                            }
                        }
                    })
                    .addOnCompleteListener(t -> {
                        image.close();
                        busy.set(false);
                    });
        } catch (RuntimeException e) {
            image.close();
            busy.set(false);
        }
    }

    public void stop() {
        active = false;
        if (session != null) { try { session.close(); } catch (Exception ignored) {} session = null; }
        if (camera != null) { try { camera.close(); } catch (Exception ignored) {} camera = null; }
        if (reader != null) { reader.close(); reader = null; }
        if (thread != null) { thread.quitSafely(); thread = null; handler = null; }
        if (scanner != null) { scanner.close(); scanner = null; }
        if (overlay != null) {
            ViewGroup parent = (ViewGroup) overlay.getParent();
            if (parent != null) parent.removeView(overlay);
            overlay = null;
            preview = null;
        }
    }

    private void emitQr(String kind, String value) {
        try {
            JSONObject data = new JSONObject().put("kind", kind);
            if ("code".equals(kind)) data.put("url", value);
            else if ("error".equals(kind)) data.put("message", value);
            emit.accept("qr", data);
        } catch (JSONException ignored) {}
    }
}
