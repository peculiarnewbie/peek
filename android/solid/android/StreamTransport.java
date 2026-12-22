package dev.peek.app;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONException;
import org.json.JSONObject;

/** Desktop WebSocket and off-UI-thread tile decoder for Peek. */
public final class StreamTransport {
    private static final ExecutorService IO = Executors.newFixedThreadPool(2);
    private static final Handler UI = new Handler(Looper.getMainLooper());

    private static final class Http {
        static final OkHttpClient CLIENT = new OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(7, TimeUnit.SECONDS)
                .pingInterval(8, TimeUnit.SECONDS)
                .build();
    }

    public interface Listener {
        void onMessage(String type, JSONObject message);
        void onFrame(Frame frame, Bitmap[] tiles, int bytes, double decodeMs);
        void onDisconnected(String reason);
    }

    public static final class Stream extends WebSocketListener {
        private final Listener listener;
        private volatile WebSocket socket;
        private volatile boolean stopped;
        private boolean first = true;
        private final Runnable timeout = () -> fail("No desktop frames yet. Check the display on the host.");

        public Stream(Listener listener) { this.listener = listener; }

        public void open(String base, String token, int scale, boolean auto, String quality,
                         int fps, boolean soft, boolean lossless, int mon, boolean copy, boolean stat) {
            UI.postDelayed(timeout, 10000);
            IO.execute(() -> {
                try {
                    if (token == null || !token.matches("[0-9a-f]{64}")) throw new IllegalArgumentException();
                    if (stopped) return;
                    String query = "/ws?v=" + Wire.PROTOCOL
                            + "&token=" + token
                            + "&q=" + quality
                            + "&scale=" + scale
                            + "&auto=" + (auto ? 1 : 0)
                            + "&fps=" + fps
                            + "&soft=" + (soft ? 1 : 0)
                            + "&mon=" + mon
                            + "&lossless=" + (lossless ? 1 : 0)
                            + "&vis=1&copy=" + (copy ? 1 : 0)
                            + "&strip=0&pal=0&cache=0&webp=1&stat=" + (stat ? 1 : 0);
                    Request request = new Request.Builder()
                            .url(base + query)
                            .header("Origin", "https://peek.peculiarnewbie.com")
                            .build();
                    WebSocket ws = Http.CLIENT.newWebSocket(request, this);
                    socket = ws;
                    if (stopped) ws.cancel();
                } catch (Exception e) {
                    fail("Couldn't open this connection. Pair the machine again.");
                }
            });
        }

        public void send(JSONObject message) {
            WebSocket ws = socket;
            if (!stopped && ws != null) ws.send(message.toString());
        }

        public void stop() {
            stopped = true;
            UI.removeCallbacks(timeout);
            WebSocket ws = socket;
            if (ws != null) {
                ws.send("{\"t\":\"rel\"}");
                ws.close(1000, "Leaving desktop");
            }
        }

        private void fail(String message) {
            UI.post(() -> {
                if (stopped) return;
                stop();
                if (socket != null) socket.cancel();
                listener.onDisconnected(message);
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            if (stopped) ws.cancel();
            else Log.i("Peek", "socket open");
        }

        @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
            if (error instanceof SSLException) fail("Couldn't verify this machine's HTTPS certificate.");
            else fail("Connection lost. Check the network and that Peek is running.");
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            ws.close(1000, null);
            switch (code) {
                case Wire.CLOSE_BAD_TOKEN -> fail("This machine revoked access. Pair it again.");
                case Wire.CLOSE_BAD_ORIGIN -> fail("This host doesn't accept this address.");
                case Wire.CLOSE_OUTDATED -> fail("The app and host need matching Peek versions.");
                default -> fail("The machine closed the connection.");
            }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (stopped) return;
            try {
                JSONObject m = new JSONObject(text);
                String type = m.getString("t");
                UI.post(() -> {
                    if (!stopped) listener.onMessage(type, m);
                });
            } catch (JSONException e) {
                fail("Invalid response from the host.");
            }
        }

        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            if (stopped || bytes.size() == 0 || bytes.getByte(0) != 1) return;
            long t0 = SystemClock.elapsedRealtimeNanos();
            try {
                byte[] data = bytes.toByteArray();
                Frame frame = new Frame(data);
                Bitmap[] tiles = new Bitmap[frame.parts.length];
                BitmapFactory.Options opts = new BitmapFactory.Options();
                for (int i = 0; i < tiles.length; i++) {
                    Frame.Part part = frame.parts[i];
                    opts.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(data, part.offset, part.length, opts);
                    if (opts.outWidth <= 0 || opts.outHeight <= 0 || opts.outWidth > part.w || opts.outHeight > part.h) {
                        throw new IllegalArgumentException();
                    }
                    opts.inJustDecodeBounds = false;
                    tiles[i] = BitmapFactory.decodeByteArray(data, part.offset, part.length, opts);
                    if (tiles[i] == null) throw new IllegalArgumentException();
                }
                double decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0;
                int size = data.length;
                UI.post(() -> {
                    if (stopped) return;
                    if (first) {
                        UI.removeCallbacks(timeout);
                        first = false;
                    }
                    listener.onFrame(frame, tiles, size, decodeMs);
                    ws.send("{\"t\":\"ack\",\"s\":" + frame.sequence + "}");
                });
            } catch (RuntimeException e) {
                fail("Couldn't decode the desktop. Try another quality setting.");
            }
        }
    }
}
