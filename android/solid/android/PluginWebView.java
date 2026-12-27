package dev.peek.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.BiConsumer;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * On-demand WebView overlay for provider plugin pages (Files, Processes, Plugins, etc.).
 * Instantiated only when the user actually opens a plugin page, adding zero startup cost.
 */
public final class PluginWebView {
    public static final int FILE_REQUEST = 43;
    /** Stands in for the page around the frame, before any script of the frame runs: its SDK
     *  (src/page_sdk.js) says hello while it loads, and answers only what comes from `parent`. */
    private static final String BRIDGE_JS = """
            (() => {
              if (window !== window.top) return;
              const send = message => PeekFrameBridge.postMessage(JSON.stringify(message));
              const stopped = new Set();
              let taken, turn = Promise.resolve();
              PeekFrameBridge.onmessage = () => taken?.();
              // Its message goes at once, so that Peek can ask about it; the bytes follow meanwhile.
              async function handOver(file, ref) {
                try {
                  send({ t: 'peek-file', ref });
                  for (let at = 0; at < file.size && !stopped.has(ref); at += 1048576) {
                    const part = await file.slice(at, at + 1048576).arrayBuffer();
                    await new Promise(done => { taken = done; PeekFrameBridge.postMessage(part); });
                  }
                } catch { send({ t: 'peek-file-failed', ref }); }
              }
              const parent = { postMessage(message) {
                const { file, ref } = message ?? {};
                if (message?.t === 'peek-cancel-machine') stopped.add(ref);
                if (!(file instanceof File)) return send(message);
                send({ ...message, file: { name: file.name, size: file.size } });
                turn = turn.then(() => handOver(file, ref));
              } };
              Object.defineProperty(window, 'parent', { value: parent, configurable: true });
              Object.defineProperty(window, '__peekReceive', { value(data) {
                if (data?.t === 'peek-machine-result') stopped.add(data.ref);
                const event = new MessageEvent('message', { data, origin: 'https://peek.peculiarnewbie.com' });
                Object.defineProperty(event, 'source', { value: parent });
                window.dispatchEvent(event);
              } });
            })();""";

    private final Activity activity;
    private final File folder;
    private final BiConsumer<String, Object> emit;
    private final Map<Integer, Entry> frames = new HashMap<>();
    private ValueCallback<Uri[]> choosing;

    private static final class Entry {
        final WebView web;
        /** When the page was last touched. */
        long touched = -10_000;
        final long opened = SystemClock.uptimeMillis();
        /** The files its page hands over, by the request they belong to. */
        final Map<String, Handed> files = new HashMap<>();
        /** Whose bytes come now. */
        Handed coming;
        Entry(WebView web) { this.web = web; }

        void forget(String ref) {
            Handed file = files.remove(ref);
            if (file != null) file.path.delete();
        }
    }

    private record Handed(File path, long size) {}

    public PluginWebView(Activity activity, BiConsumer<String, Object> emit) {
        this.activity = activity;
        this.emit = emit;
        folder = new File(activity.getCacheDir(), "pages");
        folder.mkdirs();
        File[] left = folder.listFiles();
        if (left != null) for (File file : left) file.delete();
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
        // Its text grows as Peek's does (PeekActivity.attachBaseContext).
        settings.setTextZoom(100 * activity.getResources().getConfiguration().densityDpi
                / activity.getApplicationContext().getResources().getConfiguration().densityDpi);

        Entry entry = new Entry(web);
        web.setOnTouchListener((view, event) -> {
            entry.touched = SystemClock.uptimeMillis();
            return false;
        });

        // Only the machine's own pages talk to Peek, whatever else the frame shows.
        String pageOrigin = origin(Uri.parse(loadUrl));
        Set<String> only = Set.of(pageOrigin);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addWebMessageListener(web, "PeekFrameBridge", only, (view, message, from, mainFrame, reply) -> {
                if (!mainFrame) return;
                if (message.getType() == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                    take(id, entry, message.getArrayBuffer());
                    reply.postMessage("");
                    return;
                }
                try {
                    Object data = new JSONTokener(message.getData()).nextValue();
                    if (data instanceof JSONObject said) {
                        String kind = said.optString("t"), ref = said.optString("ref");
                        if ("peek-file".equals(kind)) {
                            entry.coming = entry.files.get(ref);
                            return;
                        }
                        if ("peek-file-failed".equals(kind)) {
                            handedOver(id, entry.files.get(ref), false);
                            return;
                        }
                        if ("peek-cancel-machine".equals(kind)) entry.forget(ref);
                        if (said.opt("file") instanceof JSONObject file) {
                            entry.forget(ref);
                            Handed handed = new Handed(File.createTempFile("page-", null, folder), file.optLong("size"));
                            entry.files.put(ref, handed);
                            // The path is Peek's to say, never the page's.
                            said.put("file", new JSONObject().put("name", file.optString("name"))
                                    .put("path", handed.path.getPath()).put("size", handed.size));
                        }
                    }
                    emit.accept("frameMessage", new JSONObject()
                            .put("id", id)
                            .put("origin", origin)
                            .put("touched", SystemClock.uptimeMillis() - entry.touched < 5000)
                            .put("data", data));
                } catch (JSONException ignored) {
                } catch (IOException e) {
                    Log.w("Peek", "file from a page: " + e);
                }
            });
            WebViewCompat.addDocumentStartJavaScript(web, BRIDGE_JS, only);
        } else {
            Log.w("Peek", "This WebView is too old for the pages of apps to talk to Peek");
        }

        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> answer, FileChooserParams params) {
                if (choosing != null) choosing.onReceiveValue(null);
                choosing = answer;
                Intent pick = params.createIntent();
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    activity.startActivityForResult(pick, FILE_REQUEST);
                } catch (ActivityNotFoundException none) {
                    choosing = null;
                    return false;
                }
                return true;
            }
        });

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (pageOrigin.equals(origin(u))) return false;
                if (request.isForMainFrame() && request.hasGesture() && "https".equals(u.getScheme())) {
                    try { activity.startActivity(new Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException none) { /* Stay on the page. */ }
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if ("GET".equals(request.getMethod()) && pageOrigin.equals(origin(u))
                        && u.getEncodedPath() != null
                        && u.getEncodedPath().matches("/api/frame/[a-z0-9-]+/file/[a-zA-Z0-9_-]+")) {
                    activity.runOnUiThread(() -> confirmDownload(u));
                    return new WebResourceResponse("text/plain", "UTF-8", 204, "No content", Map.of(), null);
                }
                return null;
            }

            /** Its process ended, for want of memory or by a crash. Unanswered, Android ends Peek too. */
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w("Peek", "frame process gone, crashed: " + detail.didCrash());
                close(id);
                // Again, when it had been open for a while: a page that crashes at once stays closed.
                if (SystemClock.uptimeMillis() - entry.opened > 10_000) {
                    try { open(args); } catch (JSONException unchanged) { /* It was opened with these. */ }
                }
                return true;
            }

            @Override public void onPageFinished(WebView view, String url) {
                try {
                    emit.accept("frameLoad", new JSONObject().put("id", id));
                } catch (JSONException ignored) {}
            }
        });

        ViewGroup content = activity.findViewById(android.R.id.content);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1, Gravity.TOP | Gravity.START);
        content.addView(web, lp);
        place(web, args);
        frames.put(id, entry);
        web.loadUrl(loadUrl);
    }

    private void take(int id, Entry entry, byte[] part) {
        Handed file = entry.coming;
        // Answered or cancelled meanwhile, or more than it said there was.
        if (file == null || !entry.files.containsValue(file) || file.path.length() + part.length > file.size) return;
        try (FileOutputStream out = new FileOutputStream(file.path, true)) {
            out.write(part);
        } catch (IOException e) {
            Log.w("Peek", "file from a page: " + e);
            handedOver(id, file, false);
            return;
        }
        if (file.path.length() == file.size) handedOver(id, file, true);
    }

    private void handedOver(int id, Handed file, boolean whole) {
        if (file == null) return;
        try {
            emit.accept("frameFile", new JSONObject().put("id", id).put("path", file.path.getPath()).put("whole", whole));
        } catch (JSONException impossible) { /* Plain values. */ }
    }

    public void rect(JSONObject args) throws JSONException {
        Entry entry = frames.get(args.getInt("id"));
        if (entry != null) place(entry.web, args);
    }

    public void post(JSONObject args) throws JSONException {
        Entry entry = frames.get(args.getInt("id"));
        if (entry == null) return;
        entry.web.evaluateJavascript("window.__peekReceive?.(" + args.get("message") + ")", null);
        if (args.get("message") instanceof JSONObject said && "peek-machine-result".equals(said.optString("t"))) {
            entry.forget(said.optString("ref"));
        }
    }

    public void onFiles(int result, Intent data) {
        ValueCallback<Uri[]> answer = choosing;
        choosing = null;
        if (answer == null) return;
        ClipData several = result == Activity.RESULT_OK && data != null ? data.getClipData() : null;
        if (several == null) {
            answer.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            return;
        }
        Uri[] files = new Uri[several.getItemCount()];
        for (int i = 0; i < files.length; i++) files[i] = several.getItemAt(i).getUri();
        answer.onReceiveValue(files);
    }

    private static String origin(Uri uri) {
        return uri.getScheme() + "://" + uri.getEncodedAuthority();
    }

    public void close(int id) {
        Entry entry = frames.remove(id);
        if (entry == null) return;
        ViewGroup parent = (ViewGroup) entry.web.getParent();
        if (parent != null) parent.removeView(entry.web);
        entry.web.destroy();
        for (String ref : entry.files.keySet().toArray(new String[0])) entry.forget(ref);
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
        Log.i("Peek", "framePlace " + left + "," + top + " " + width + "x" + height);
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) web.getLayoutParams();
        if (lp.leftMargin != left || lp.topMargin != top || lp.width != width || lp.height != height) {
            lp.leftMargin = left;
            lp.topMargin = top;
            lp.width = width;
            lp.height = height;
            web.setLayoutParams(lp);
        }
        // Behind a question of Peek's own. Hidden, the page would take itself for left.
        web.setTranslationX(area.optBoolean("aside") ? 2f * content.getWidth() : 0);
        web.setVisibility(width > 0 && height > 0 ? View.VISIBLE : View.GONE);
    }

    private void confirmDownload(Uri uri) {
        if (activity.isDestroyed() || activity.isFinishing()) return;
        new AlertDialog.Builder(activity)
                .setTitle("Save file to Downloads?")
                .setMessage(uri.getHost())
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Download", (d, w) -> Downloads.inBackground(activity, () -> fetch(uri)))
                .show();
    }

    private void fetch(Uri uri) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) URI.create(uri.toString()).toURL().openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(30000);
            if (conn.getResponseCode() != 200) throw new IOException("Status " + conn.getResponseCode());
            Downloads.save(activity, FileName.of(conn.getHeaderField("Content-Disposition")), conn.getInputStream(),
                    conn.getContentLengthLong());
        } finally {
            conn.disconnect();
        }
    }
}
