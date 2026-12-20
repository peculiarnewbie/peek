package dev.peek.android;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONException;
import org.json.JSONObject;

final class Transport {
    static final ExecutorService IO = Executors.newFixedThreadPool(4);
    private static final Handler UI = new Handler(Looper.getMainLooper());

    private static class Http {
        static final OkHttpClient CLIENT = new OkHttpClient.Builder().followRedirects(false)
                .followSslRedirects(false).retryOnConnectionFailure(false).connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(7, TimeUnit.SECONDS).pingInterval(8, TimeUnit.SECONDS).build();
    }

    // Initialize the HTTP stack in parallel with the first layout, without opening a socket.
    static void warm() { IO.execute(() -> Http.CLIENT.dispatcher()); }

    static void mark(String name) { Log.i("PeekNative", name + " " + System.currentTimeMillis()); }

    static class Problem extends IOException {
        Problem(String message) { super(message); }
    }

    private static JSONObject json(Request.Builder request) throws Exception {
        try (Response reply = Http.CLIENT.newCall(request.build()).execute()) {
            if (reply.code() == 403) throw new Problem("That code is invalid, expired or already used. Get a new code on the machine.");
            if (reply.code() == 429) throw new Problem("Too many attempts. Wait a few minutes before trying again.");
            if (!reply.isSuccessful()) throw new Problem("This address didn’t accept the request. Check the host and port.");
            return new JSONObject(reply.peekBody(256 * 1024).string());
        }
    }

    static JSONObject about(String base) throws Exception {
        JSONObject info = json(new Request.Builder().url(base + "/.well-known/peek"));
        if (info.getInt("protocol") != Wire.PROTOCOL) throw new Problem("This machine needs a different version of Peek.");
        if (!info.getString("id").matches("[a-f0-9]{16}")) throw new Problem("This address doesn’t identify a Peek host.");
        return info;
    }

    static Machines.Machine pair(PairLink link) throws Exception {
        JSONObject info = about(link.base);
        String body = new JSONObject().put("code", link.code).put("label", "Peek on Android").toString();
        JSONObject reply = json(new Request.Builder().url(link.base + "/api/pair")
                .post(RequestBody.create(body, MediaType.get("application/json"))));
        return Machines.paired(link.base, info, reply);
    }

    static String message(Exception e) {
        if (e instanceof Problem) return e.getMessage();
        if (e instanceof SSLException) return "Couldn’t verify this machine’s HTTPS certificate.";
        if (e instanceof JSONException) return "Unexpected response. Check that the address runs Peek.";
        if (e instanceof IOException) return "Can’t reach the machine. Check its address, Wi-Fi and Tailscale.";
        return "Couldn’t save access on this device. Try pairing again.";
    }

    interface Listener {
        void hello(JSONObject message);
        void draw(Frame frame, Bitmap[] tiles);
        void status(String kind, JSONObject message);
        void disconnected(String reason, boolean retry);
    }

    static final class Stream extends WebSocketListener {
        private final Listener listener;
        private volatile WebSocket socket;
        private volatile boolean stopped;
        private boolean first = true;
        private final Runnable timeout = () -> fail("No desktop frames yet. Check the display on the host.", true);

        Stream(Listener listener) { this.listener = listener; }

        void open(Machines.Machine machine, int scale) {
            int p = machine.preset, mon = machine.monitor;
            open(machine.base, machine::token, scale, Wire.SCALE[p] == 0, Wire.QUALITY[p],
                    Wire.FPS[p], Wire.SOFT[p], true, mon);
        }

        void open(String base, java.util.concurrent.Callable<String> credential, int scale,
                boolean auto, String quality, int fps, boolean soft, boolean lossless, int mon) {
            UI.postDelayed(timeout, 10000);
            IO.execute(() -> {
                try {
                    String token = credential.call();
                    if (!token.matches("[0-9a-f]{64}")) throw new IllegalArgumentException();
                    if (stopped) return;
                    String query = "/ws?v=" + Wire.PROTOCOL + "&token=" + token + "&q=" + quality
                            + "&scale=" + scale + "&auto=" + (auto ? 1 : 0)
                            + "&fps=" + fps + "&soft=" + (soft ? 1 : 0)
                            + "&mon=" + mon + "&lossless=" + (lossless ? 1 : 0) + "&vis=1&copy=0&strip=0&pal=0&cache=0&webp=1&stat=0";
                    Request request = new Request.Builder().url(base + query)
                            .header("Origin", base).build();
                    WebSocket ws = Http.CLIENT.newWebSocket(request, this);
                    socket = ws;
                    if (stopped) ws.cancel();
                } catch (Exception e) {
                    fail("Couldn’t unlock this connection. Pair the machine again.", false);
                }
            });
        }

        void send(JSONObject message) {
            WebSocket ws = socket;
            if (!stopped && ws != null) ws.send(message.toString());
        }

        void stop() {
            stopped = true;
            UI.removeCallbacks(timeout);
            WebSocket ws = socket;
            if (ws != null) ws.close(1000, "Leaving desktop");
        }

        private void fail(String message, boolean retry) {
            UI.post(() -> {
                if (stopped) return;
                stop();
                if (socket != null) socket.cancel();
                listener.disconnected(message, retry);
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            if (stopped) ws.cancel(); else mark("socket");
        }

        @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
            if (error instanceof SSLException) fail("Couldn’t verify this machine’s HTTPS certificate.", false);
            else fail("Connection lost. Check the network and that Peek is running.", true);
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            ws.close(1000, null);
            switch (code) {
                case Wire.CLOSE_BAD_TOKEN -> fail("This machine revoked access. Pair it again.", false);
                case Wire.CLOSE_BAD_ORIGIN -> fail("This host doesn’t accept this address.", false);
                case Wire.CLOSE_OUTDATED -> fail("The app and host need matching Peek versions.", false);
                default -> fail("The machine closed the connection.", true);
            }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (stopped) return;
            try {
                JSONObject m = new JSONObject(text);
                String type = m.getString("t");
                UI.post(() -> {
                    if (stopped) return;
                    if (type.equals("hello")) listener.hello(m);
                    else listener.status(type, m);
                });
            } catch (JSONException e) {
                fail("Invalid response from the host.", false);
            }
        }

        // OkHttp serializes these callbacks on its reader thread. Only the UI thread
        // touches the backing canvas, and a frame is acknowledged after composition.
        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            if (stopped || bytes.size() == 0 || bytes.getByte(0) != 1) return;
            try {
                byte[] data = bytes.toByteArray();
                Frame frame = new Frame(data);
                Bitmap[] tiles = new Bitmap[frame.parts.length];
                BitmapFactory.Options opts = new BitmapFactory.Options();
                for (int i = 0; i < tiles.length; i++) {
                    Frame.Part part = frame.parts[i];
                    opts.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(data, part.offset, part.length, opts);
                    if (opts.outWidth <= 0 || opts.outHeight <= 0 || opts.outWidth > part.w || opts.outHeight > part.h)
                        throw new IllegalArgumentException();
                    opts.inJustDecodeBounds = false;
                    tiles[i] = BitmapFactory.decodeByteArray(data, part.offset, part.length, opts);
                    if (tiles[i] == null) throw new IllegalArgumentException();
                }
                UI.post(() -> {
                    if (stopped) return;
                    if (first) {
                        UI.removeCallbacks(timeout);
                        first = false;
                    }
                    listener.draw(frame, tiles);
                    ws.send("{\"t\":\"ack\",\"s\":" + frame.sequence + "}");
                });
            } catch (RuntimeException e) {
                fail("Couldn’t decode the desktop. Try another quality setting.", false);
            }
        }
    }
}
