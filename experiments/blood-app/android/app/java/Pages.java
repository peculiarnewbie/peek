package dev.peek.blood;

import android.content.Intent;
import android.view.View;
import java.io.*;
import java.util.concurrent.ConcurrentHashMap;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** AndroidX WebKit owns the exact origin, main-frame and touch checks. Keep
 * provider file paths here. Neither the document nor Blood can choose one. */
final class Pages {
    private final MainActivity activity;
    private PluginWebView web;
    private long document, serial;
    // The provider sends metadata followed by WebMessage array buffers. Only
    // publish a handle once the last byte has reached the private cache.
    private JSONObject pending;
    private File receiving;
    private String reference;
    private record Upload(File file, long size, String ref) {}
    private final ConcurrentHashMap<Long,Upload> files = new ConcurrentHashMap<>();
    Pages(MainActivity activity) { this.activity = activity; }

    void open(long id, String link) {
        try {
            if (web == null) web = new PluginWebView(activity,this::receive);
            document = id;
            web.open(area().put("url",link));
        } catch (JSONException ignored) {}
    }

    private JSONObject area() throws JSONException {
        View root = activity.findViewById(android.R.id.content);
        android.graphics.Insets insets = root.getRootWindowInsets().getInsets(
            android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.ime());
        int top = insets.top + Math.round(52 * activity.getResources().getDisplayMetrics().density);
        return new JSONObject().put("id",document).put("viewport",root.getWidth()).put("left",insets.left)
            .put("top",top).put("width",root.getWidth()-insets.left-insets.right)
            .put("height",Math.max(0,root.getHeight()-top-insets.bottom));
    }
    void resize(boolean aside) {
        try { if (web != null && document != 0) web.rect(area().put("aside",aside)); }
        catch (JSONException ignored) {}
    }

    private void receive(String what,Object event) {
        if (!(event instanceof JSONObject envelope) || document == 0 || envelope.optLong("id") != document) return;
        if (what.equals("frameLoad")) { activity.event(document,45,null); return; }
        if (what.equals("frameFile")) {
            if (pending != null && receiving.getPath().equals(envelope.optString("path"))) {
                sendFile(pending,receiving,reference,envelope.optBoolean("whole"));
                pending = null;
            }
            return;
        }
        if (!what.equals("frameMessage")) return;
        JSONObject data = envelope.optJSONObject("data");
        if (data == null) return;
        try {
            String ref = data.optString("ref");
            if ("peek-cancel-machine".equals(data.optString("t"))) {
                if (ref.equals(reference)) pending = null;
                files.entrySet().removeIf(e -> e.getValue().ref.equals(ref));
            }
            if (data.remove("file") instanceof JSONObject file) {
                File path = new File(file.getString("path"));
                long size = file.getLong("size");
                File folder = new File(activity.getCacheDir(),"pages");
                if (size < 0 || size > (64L<<20) || !folder.equals(path.getParentFile()) || !path.isFile()) return;
                file.remove("path");
                envelope.put("file",file);
                if (size == 0) sendFile(envelope,path,ref,true);
                else { pending = envelope; receiving = path; reference = ref; }
                return;
            }
            activity.event(document,46,envelope.toString().getBytes(UTF_8));
        } catch (JSONException ignored) {}
    }

    private void sendFile(JSONObject envelope,File path,String ref,boolean complete) {
        try {
            long size = envelope.getJSONObject("file").getLong("size");
            if (complete && path.isFile() && path.length() == size) {
                files.put(++serial,new Upload(path,size,ref));
                envelope.put("resource",serial);
            }
            activity.event(document,46,envelope.toString().getBytes(UTF_8));
        } catch (JSONException ignored) {}
    }

    File upload(long id) throws IOException {
        Upload file = files.remove(id);
        if (file == null || !file.file.isFile() || file.file.length() != file.size) throw new IOException();
        return file.file;
    }

    void post(long id,String message) {
        if (id != document || web == null) return;
        try {
            JSONObject data = new JSONObject(message);
            web.post(new JSONObject().put("id",id).put("message",data));
            if ("peek-machine-result".equals(data.optString("t")))
                files.entrySet().removeIf(e -> e.getValue().ref.equals(data.optString("ref")));
        } catch (JSONException ignored) {}
    }

    void chosen(int result, Intent intent) { if (web != null) web.onFiles(result,intent); }
    void close(long id) {
        if (document != id && id != 0) return;
        if (web != null) web.closeAll();
        pending = null;
        files.clear();
        document = 0;
    }
}
