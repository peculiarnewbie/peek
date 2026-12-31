package dev.peek.blood;

import java.io.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Per-Activity cancellation and bounded, credential-free redirects (all disabled). */
final class Requests {
    private final MainActivity activity;
    private final ConcurrentHashMap<Long,Call> calls = new ConcurrentHashMap<>();
    Requests(MainActivity activity) { this.activity = activity; }

    void abort(long id) {
        Call call = calls.remove(id);
        if (call != null) call.cancel();
    }

    void close() {
        for (Call call : calls.values()) call.cancel();
        calls.clear();
    }

    private void reply(long id, int status, byte[] body) {
        activity.event(id, 30, MainActivity.buffer(4 + body.length).putInt(status).put(body).array());
    }

    void start(long id, long timeout, String metadata) {
        try {
            JSONObject meta = new JSONObject(metadata);
            String url = meta.getString("url");
            if (!url.startsWith("https://")) throw new IOException();
            Request.Builder request = new Request.Builder().url(Routes.rewriteUrl(url))
                .header("Cache-Control", "no-store").header("Origin", "https://peek.peculiarnewbie.com");
            if (meta.has("bearer")) request.header("Authorization", "Bearer " + meta.getString("bearer"));
            if (meta.has("body")) request.post(RequestBody.create(meta.getString("body"), MediaType.get("application/json")));
            if (meta.has("resource")) {
                File file = activity.pages.upload(meta.getLong("resource"));
                request.header("x-peek-source",meta.getString("source")).header("x-peek-grant",meta.getString("grant"))
                    .post(RequestBody.create(file, MediaType.get("application/octet-stream")));
            }
            Call call = MainActivity.Http.client.newCall(request.build());
            call.timeout().timeout(timeout, TimeUnit.MILLISECONDS);
            calls.put(id,call);
            call.enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException failure) {
                    if (calls.remove(id,call)) reply(id,0,new byte[failure instanceof InterruptedIOException ? 1 : 0]);
                }
                @Override public void onResponse(Call call, Response response) {
                    try (response) {
                        int limit = 8 << 20;
                        byte[] data = response.body().byteStream().readNBytes(limit+1);
                        if (data.length > limit) throw new IOException();
                        if (calls.remove(id,call)) reply(id,response.code(),data);
                    } catch (IOException e) { onFailure(call,e); }
                }
            });
        } catch (JSONException | IOException | RuntimeException e) { reply(id,0,new byte[0]); }
    }
}
