package dev.peek.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.net.Uri;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.HashMap;
import java.util.Map;
import java.util.function.BiConsumer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * On-demand WebView overlay for provider plugin pages (Files, Processes, Plugins, etc.).
 * Instantiated only when the user actually opens a plugin page, adding zero startup cost.
 */
public final class PluginWebView {
    private static final String BRIDGE_JS =
            "(function(){if(window.__peekBridge)return;window.__peekBridge=1;"
            + "var orig=window.parent&&window.parent.postMessage;"
            + "try{Object.defineProperty(window,'parent',{value:{postMessage:function(m){"
            + "try{window.PeekFrameBridge.post(JSON.stringify(m));}catch(e){}"
            + "}}});}catch(e){window.postMessage=function(m){try{window.PeekFrameBridge.post(JSON.stringify(m));}catch(_){}};}"
            + "})();";

    private final Activity activity;
    private final BiConsumer<String, Object> emit;
    private final Map<Integer, Entry> frames = new HashMap<>();

    private static final class Entry {
        final WebView web;
        final String origin;
        Entry(WebView web, String origin) { this.web = web; this.origin = origin; }
    }

    public PluginWebView(Activity activity, BiConsumer<String, Object> emit) {
        this.activity = activity;
        this.emit = emit;
    }

    public void open(JSONObject args) throws JSONException {
        int id = args.getInt("id");
        String rawUrl = args.getString("url");
        URI uri;
        try { uri = URI.create(rawUrl); }
        catch (IllegalArgumentException e) { return; }
        if (!Routes.machine(uri)) return;
        String origin = uri.getScheme() + "://" + uri.getRawAuthority();
        String loadUrl = Routes.rewriteUrl(rawUrl);

        Entry existing = frames.get(id);
        if (existing != null) {
            place(existing.web, args);
            if (!loadUrl.equals(existing.web.getUrl())) existing.web.loadUrl(loadUrl);
            return;
        }

        WebView web = new WebView(activity);
        web.setBackgroundColor(0xff0d0d0d);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(false);

        web.addJavascriptInterface(new Object() {
            @JavascriptInterface public void post(String json) {
                activity.runOnUiThread(() -> {
                    try {
                        Object parsed = new org.json.JSONTokener(json).nextValue();
                        emit.accept("frameMessage", new JSONObject()
                                .put("id", id)
                                .put("origin", origin)
                                .put("data", parsed));
                    } catch (JSONException ignored) {}
                });
            }
        }, "PeekFrameBridge");

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                try { return !Routes.machine(URI.create(u.toString())); }
                catch (IllegalArgumentException e) { return true; }
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if ("GET".equals(request.getMethod())
                        && u.getEncodedPath() != null
                        && u.getEncodedPath().matches("/api/frame/[a-z0-9-]+/file/[a-zA-Z0-9_-]+")) {
                    activity.runOnUiThread(() -> confirmDownload(u));
                    return new WebResourceResponse("text/plain", "UTF-8", 204, "No content", Map.of(), null);
                }
                return null;
            }

            @Override public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(BRIDGE_JS, null);
                try {
                    emit.accept("frameLoad", new JSONObject().put("id", id));
                } catch (JSONException ignored) {}
            }
        });

        ViewGroup content = activity.findViewById(android.R.id.content);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1, Gravity.TOP | Gravity.START);
        content.addView(web, lp);
        place(web, args);
        frames.put(id, new Entry(web, origin));
        web.loadUrl(loadUrl);
    }

    public void rect(JSONObject args) throws JSONException {
        Entry entry = frames.get(args.getInt("id"));
        if (entry != null) place(entry.web, args);
    }

    public void post(JSONObject args) throws JSONException {
        Entry entry = frames.get(args.getInt("id"));
        if (entry == null) return;
        String msg = args.get("message").toString();
        String js = "window.dispatchEvent(new MessageEvent('message',{data:" + msg
                + ",origin:'https://peek.peculiarnewbie.com'}));";
        entry.web.evaluateJavascript(js, null);
    }

    public void close(int id) {
        Entry entry = frames.remove(id);
        if (entry == null) return;
        ViewGroup parent = (ViewGroup) entry.web.getParent();
        if (parent != null) parent.removeView(entry.web);
        entry.web.destroy();
    }

    public void closeAll() {
        for (Integer id : frames.keySet().toArray(new Integer[0])) close(id);
    }

    private void place(WebView web, JSONObject area) throws JSONException {
        ViewGroup content = activity.findViewById(android.R.id.content);
        double vp = area.optDouble("viewport", 0);
        if (vp <= 0 || content.getWidth() <= 0) return;
        float k = content.getWidth() / (float) vp;
        int left = Math.round((float) area.optDouble("left", 0) * k);
        int top = Math.round((float) area.optDouble("top", 0) * k);
        int width = Math.max(0, Math.round((float) area.optDouble("width", 0) * k));
        int height = Math.max(0, Math.round((float) area.optDouble("height", 0) * k));
        android.util.Log.i("Peek", "framePlace " + left + "," + top + " " + width + "x" + height);
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) web.getLayoutParams();
        if (lp.leftMargin != left || lp.topMargin != top || lp.width != width || lp.height != height) {
            lp.leftMargin = left;
            lp.topMargin = top;
            lp.width = width;
            lp.height = height;
            web.setLayoutParams(lp);
        }
        web.setVisibility(width > 0 && height > 0 ? View.VISIBLE : View.GONE);
    }

    private void confirmDownload(Uri uri) {
        if (activity.isDestroyed() || activity.isFinishing()) return;
        new AlertDialog.Builder(activity)
                .setTitle("Save file to Downloads?")
                .setMessage(uri.getHost())
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Download", (d, w) -> new Thread(() -> saveFile(uri), "Peek file download").start())
                .show();
    }

    private void saveFile(Uri uri) {
        var resolver = activity.getContentResolver();
        Uri pending = null;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) URI.create(uri.toString()).toURL().openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(30000);
            if (conn.getResponseCode() != 200) throw new IOException();
            String name = URLUtil.guessFileName("https://localhost/download",
                    conn.getHeaderField("Content-Disposition"), conn.getContentType());
            ContentValues fields = new ContentValues();
            fields.put(MediaStore.Downloads.DISPLAY_NAME, name.replace('/', '_').replace('\\', '_'));
            fields.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
            fields.put(MediaStore.Downloads.IS_PENDING, 1);
            pending = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, fields);
            if (pending == null) throw new IOException();
            try (var in = conn.getInputStream(); var out = resolver.openOutputStream(pending)) {
                long total = in.transferTo(out);
                if (conn.getContentLengthLong() >= 0 && total != conn.getContentLengthLong()) throw new IOException();
            }
            fields.clear();
            fields.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(pending, fields, null, null) != 1) throw new IOException();
            pending = null;
            activity.runOnUiThread(() -> Toast.makeText(activity, "Saved to Downloads.", Toast.LENGTH_LONG).show());
        } catch (IOException | RuntimeException failed) {
            activity.runOnUiThread(() -> Toast.makeText(activity, "Could not save the file. Request a new download.", Toast.LENGTH_LONG).show());
        } finally {
            if (conn != null) conn.disconnect();
            if (pending != null) resolver.delete(pending, null, null);
        }
    }
}
