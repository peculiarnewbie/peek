package dev.peek.hosted;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.*;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.HttpURLConnection;
import java.util.Map;

/** The same Vite output used by the hosted site, including the unhydrated first paint. */
public final class MainActivity extends Activity {
    private WebView web;
    private PermissionRequest camera;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback exit;
    private Updates updates;
    private boolean foreground;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        updates = new Updates(this);
        web = new WebView(this);
        web.setFocusableInTouchMode(true);
        web.setBackgroundColor(0xff0d0d0d);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(false);
        // Each install carries an atomic asset graph. A stale service worker must never replace it.
        ServiceWorkerController.getInstance().getServiceWorkerWebSettings().setBlockNetworkLoads(true);
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.setOnApplyWindowInsetsListener((v, insets) -> {
            var edges = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
            var params = (ViewGroup.MarginLayoutParams)v.getLayoutParams();
            if (params.leftMargin != edges.left || params.topMargin != edges.top ||
                    params.rightMargin != edges.right || params.bottomMargin != edges.bottom) {
                params.setMargins(edges.left, edges.top, edges.right, edges.bottom);
                v.setLayoutParams(params);
            }
            return insets;
        });
        setContentView(web);
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, () -> {
            if (fullscreen != null) closeFullscreen();
            else if (web.canGoBack()) web.goBack();
            else if (web.getUrl() != null && !"/".equals(Uri.parse(web.getUrl()).getPath())) web.loadUrl(Routes.HOME);
            else moveTaskToBack(true);
        });
        open(getIntent(), true);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        open(intent, false);
    }

    private void open(Intent intent, boolean initial) {
        String action = intent.getAction();
        String url = null;
        boolean manual = "dev.peek.hosted.UPDATES".equals(action);
        if (Intent.ACTION_VIEW.equals(action) || Intent.ACTION_SEND.equals(action)) {
            boolean share = Intent.ACTION_SEND.equals(action);
            url = Routes.link(share ? intent.getStringExtra(Intent.EXTRA_TEXT) : intent.getDataString(), share);
            if (url == null) toast("Use a Peek link with a full Tailscale machine name.");
            // Keep pairing fragments out of a recreated task.
            setIntent(new Intent(Intent.ACTION_MAIN));
        } else if ("dev.peek.hosted.FAVORITE".equals(action)) url = Routes.HOME + "?favorite";
        else if ("dev.peek.hosted.A".equals(action)) url = Routes.HOME + "?shortcut=a";
        else if ("dev.peek.hosted.B".equals(action)) url = Routes.HOME + "?shortcut=b";
        if (url != null || initial) {
            closeFullscreen();
            web.loadUrl(url == null ? Routes.HOME : url);
        }
        if (manual) web.post(() -> updates.check(true));
    }

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        web.onResume();
        // A shortcut or pairing intent can open a screen without a single touch.
        // The shared viewer pauses when document.hasFocus() is false.
        if (fullscreen == null && !web.hasFocus()) web.requestFocus();
        updates.resume();
        web.postDelayed(() -> {
            if (foreground && !isDestroyed() && homeVisible()) updates.check(false);
        }, 4500);
    }
    boolean homeVisible() {
        return foreground && web.getUrl() != null && Routes.HOME.equals(web.getUrl()) && camera == null && fullscreen == null;
    }
    @Override protected void onPause() {
        foreground = false;
        web.onPause();
        super.onPause();
    }
    @Override protected void onDestroy() {
        updates.close();
        if (camera != null) camera.deny();
        closeFullscreen();
        ((ViewGroup)web.getParent()).removeView(web);
        web.destroy();
        super.onDestroy();
    }

    void toast(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }

    private static boolean local(Uri uri) {
        return "https".equals(uri.getScheme()) && "peek.peculiarnewbie.com".equals(uri.getEncodedAuthority());
    }
    private static boolean remote(Uri uri) {
        try { return Routes.machine(URI.create(uri.toString())); }
        catch (IllegalArgumentException invalid) { return false; }
    }
    private static WebResourceResponse missing() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not found", Map.of(),
            new ByteArrayInputStream(new byte[0]));
    }

    private final class Client extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!request.isForMainFrame()) return !remote(uri) && !"about:blank".equals(uri.toString());
            if (local(uri) && Routes.document(uri.getEncodedPath())) return false;
            if (request.hasGesture() && "https".equals(uri.getScheme()) && uri.getHost() != null &&
                    (!local(uri) || uri.getEncodedPath().startsWith("/android/"))) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
                catch (ActivityNotFoundException absent) { toast("No browser is available to open this link."); }
            }
            return true;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!local(uri)) {
                if (request.isForMainFrame() || !remote(uri)) return missing();
                // Provider links are single-use. DownloadListener runs after Chromium spends the ticket.
                if ("GET".equals(request.getMethod()) &&
                        uri.getEncodedPath().matches("/api/frame/[a-z0-9-]+/file/[a-zA-Z0-9_-]+")) {
                    runOnUiThread(() -> download(uri));
                    return new WebResourceResponse("text/plain", "UTF-8", 204, "No content", Map.of(), null);
                }
                return null;
            }
            String path = uri.getEncodedPath();
            if (!"GET".equals(request.getMethod()) || request.isForMainFrame() && !Routes.document(path)) return missing();
            String file = Routes.asset(path);
            if (file == null) return missing();
            String mime = file.endsWith(".js") ? "application/javascript" : file.endsWith(".css") ? "text/css"
                : file.endsWith(".png") ? "image/png" : file.endsWith(".svg") ? "image/svg+xml"
                : file.endsWith(".html") ? "text/html" : file.endsWith(".webmanifest") ? "application/manifest+json"
                : "application/octet-stream";
            try {
                return new WebResourceResponse(mime, "UTF-8", 200, "OK", Build.HEADERS, getAssets().open(file));
            } catch (IOException absent) { return missing(); }
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            recreate();
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override public void onPermissionRequest(PermissionRequest request) {
            String[] resources = request.getResources();
            if (!foreground || camera != null || !local(request.getOrigin()) || resources.length != 1 ||
                    !PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0])) {
                request.deny();
            } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            } else {
                camera = request;
                requestPermissions(new String[]{Manifest.permission.CAMERA}, 17);
            }
        }
        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request == camera) camera = null;
        }
        @Override public void onShowCustomView(View view, CustomViewCallback callback) {
            if (fullscreen != null) { callback.onCustomViewHidden(); return; }
            fullscreen = view;
            exit = callback;
            web.setVisibility(View.GONE);
            addContentView(view, new ViewGroup.LayoutParams(-1, -1));
            var bars = getWindow().getInsetsController();
            bars.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            bars.hide(WindowInsets.Type.systemBars());
        }
        @Override public void onHideCustomView() { closeFullscreen(); }
    }

    @Override public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        super.onRequestPermissionsResult(code, names, results);
        if (code == 17 && camera != null) {
            var request = camera;
            camera = null;
            if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED)
                request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            else request.deny();
        }
    }

    private void closeFullscreen() {
        if (fullscreen == null) return;
        ((ViewGroup)fullscreen.getParent()).removeView(fullscreen);
        fullscreen = null;
        web.setVisibility(View.VISIBLE);
        getWindow().getInsetsController().show(WindowInsets.Type.systemBars());
        exit.onCustomViewHidden();
    }

    private void download(Uri uri) {
        if (!foreground || isDestroyed()) return;
        new AlertDialog.Builder(this).setTitle("Save file to Downloads?").setMessage(uri.getHost())
            .setNegativeButton("Cancel", null).setPositiveButton("Download", (dialog, which) ->
                new Thread(() -> save(uri), "Peek file download").start()).show();
    }

    private void save(Uri uri) {
        var resolver = getContentResolver();
        Uri pending = null;
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection)URI.create(uri.toString()).toURL().openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(30000);
            if (connection.getResponseCode() != 200) throw new IOException();
            String name = URLUtil.guessFileName("https://localhost/download",
                connection.getHeaderField("Content-Disposition"), connection.getContentType());
            ContentValues fields = new ContentValues();
            fields.put(MediaStore.Downloads.DISPLAY_NAME, name.replace('/', '_').replace((char)92, '_'));
            fields.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
            fields.put(MediaStore.Downloads.IS_PENDING, 1);
            pending = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, fields);
            if (pending == null) throw new IOException();
            try (var input = connection.getInputStream(); var output = resolver.openOutputStream(pending)) {
                long total = input.transferTo(output);
                if (connection.getContentLengthLong() >= 0 && total != connection.getContentLengthLong())
                    throw new IOException();
            }
            fields.clear();
            fields.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(pending, fields, null, null) != 1) throw new IOException();
            pending = null;
            runOnUiThread(() -> toast("Saved to Downloads."));
        } catch (IOException | RuntimeException failed) {
            runOnUiThread(() -> toast("Could not save the file. Request a new download."));
        } finally {
            if (connection != null) connection.disconnect();
            if (pending != null) resolver.delete(pending, null, null);
        }
    }
}
