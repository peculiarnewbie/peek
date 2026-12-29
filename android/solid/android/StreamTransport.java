package dev.peek.app;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import java.io.IOException;
import java.security.cert.CertificateException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import javax.net.ssl.SSLPeerUnverifiedException;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.Buffer;
import okio.ByteString;
import org.json.JSONException;
import org.json.JSONObject;

/** The desktop's WebSocket, and its tiles decoded off the UI thread. When to connect again, and what
 *  to say meanwhile, is up to transport.ts. */
public final class StreamTransport {
    private static final ExecutorService IO = Executors.newFixedThreadPool(2);
    private static final ExecutorService DECODE = Executors.newFixedThreadPool(3);
    private static final Handler UI = new Handler(Looper.getMainLooper());

    private static final class Http {
        static final OkHttpClient CLIENT = new OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                // A name can have several addresses, and only some may answer.
                .retryOnConnectionFailure(true)
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(7, TimeUnit.SECONDS)
                .pingInterval(8, TimeUnit.SECONDS)
                .build();
    }

    /** An image copied on the host, which it holds for us once. Answered on another thread, if at all. */
    static void clipImage(String base, String id, Consumer<byte[]> answer) {
        if (!id.matches("[0-9a-f]{16,128}")) return;
        IO.execute(() -> {
            Request request = new Request.Builder().url(base + "/api/clip/" + id)
                    .header("Origin", "https://peek.peculiarnewbie.com").build();
            try (Response response = Http.CLIENT.newCall(request).execute()) {
                if (response.code() != 200) throw new IOException("Status " + response.code());
                answer.accept(response.body().byteStream().readNBytes(ClipImages.MAX + 1));
            } catch (IOException e) {
                Log.w("Peek", "clipboard image: " + e);
            }
        });
    }

    /** All on the UI thread, and nothing after stop() or the one onClosed or onBadFrame. */
    public interface Listener {
        void onOpen();
        void onMessage(JSONObject message, int bytes);
        /** An image copied on a host too old to be asked for it by clipImage(). */
        void onImage(byte[] png);
        void onFrame(Frame frame, Bitmap[] tiles, byte[][] palettes, int bytes, double decodeMs);
        /** `code` is the host's close code, or 0 when the connection was lost or never made. */
        void onClosed(int code, String why);
        /** Later frames build on this one, so the host has to start over. */
        void onBadFrame(String why);
    }

    public static final class Stream extends WebSocketListener {
        private final Listener listener;
        private final JpegTemplates jpegTemplates = new JpegTemplates();
        private final VideoRegionDecoder videoDecoder = new VideoRegionDecoder();
        private volatile WebSocket socket;
        private volatile boolean stopped;

        public Stream(Listener listener) { this.listener = listener; }

        /** `query` has the stream's settings, as the `cfg` message names them. */
        public void open(String base, String token, String query) {
            IO.execute(() -> {
                try {
                    if (token == null || !token.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("token");
                    if (stopped) return;
                    Request request = new Request.Builder()
                            .url(base + "/ws?v=" + Wire.PROTOCOL + "&token=" + token + "&clipurl=1" + query)
                            .header("Origin", "https://peek.peculiarnewbie.com")
                            .build();
                    WebSocket ws = Http.CLIENT.newWebSocket(request, this);
                    socket = ws;
                    if (stopped) ws.cancel();
                } catch (RuntimeException e) {
                    end(() -> listener.onClosed(Wire.CLOSE_BAD_TOKEN, "Invalid address or token"));
                }
            });
        }

        public void send(JSONObject message) {
            WebSocket ws = socket;
            if (!stopped && ws != null) ws.send(message.toString());
        }

        /** An image for the host's clipboard. */
        public void sendImage(byte[] png) {
            WebSocket ws = socket;
            if (!stopped && ws != null) ws.send(new Buffer().writeByte(1).write(png).readByteString());
        }

        public void stop() {
            stopped = true;
            WebSocket ws = socket;
            if (ws != null) {
                ws.send("{\"t\":\"rel\"}");
                ws.close(1000, "Leaving desktop");
            }
            IO.execute(() -> {
                videoDecoder.close();
                jpegTemplates.clear();
            });
        }

        private void end(Runnable report) {
            IO.execute(() -> {
                videoDecoder.close();
                jpegTemplates.clear();
            });
            UI.post(() -> {
                if (stopped) return;
                stopped = true;
                if (socket != null) socket.cancel();
                report.run();
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            UI.post(() -> { if (!stopped) listener.onOpen(); });
        }

        @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
            Log.w("Peek", "socket: " + error);
            end(() -> listener.onClosed(0, certificate(error) ? "certificate" : ""));
        }

        /** Not every SSLException: a connection cut during the handshake is one too. */
        private static boolean certificate(Throwable error) {
            if (error instanceof SSLPeerUnverifiedException) return true;
            for (Throwable t = error; t != null; t = t.getCause()) if (t instanceof CertificateException) return true;
            return false;
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            ws.close(1000, null);
            end(() -> listener.onClosed(code, reason));
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (stopped) return;
            try {
                JSONObject m = new JSONObject(text);
                UI.post(() -> { if (!stopped) listener.onMessage(m, text.length()); });
            } catch (JSONException e) {
                Log.w("Peek", "message: " + e);
            }
        }

        @Override public void onMessage(WebSocket ws, ByteString bytes) {
            if (stopped || bytes.size() == 0) return;
            if (bytes.getByte(0) == 2) {
                byte[] png = bytes.substring(1).toByteArray();
                UI.post(() -> { if (!stopped) listener.onImage(png); });
            }
            if (bytes.getByte(0) != 1) return;
            long t0 = SystemClock.elapsedRealtimeNanos();
            try {
                byte[] data = bytes.toByteArray();
                Frame frame = new Frame(data);
                int tplKey = JpegTemplates.key(frame.quality, frame.flags);
                Bitmap[] tiles = new Bitmap[frame.parts.length];
                byte[][] palettes = new byte[frame.parts.length][];
                // Prime JPEG templates before parallel decoding, and run stateful video decode sequentially.
                boolean hasParallel = false;
                for (int i = 0; i < frame.parts.length; i++) {
                    Frame.Part p = frame.parts[i];
                    if (p.format == Wire.FMT_JPEG) {
                        jpegTemplates.prime(tplKey, data, p.offset, p.length);
                        hasParallel = true;
                    } else if (p.format == Wire.FMT_VIDEO) {
                        tiles[i] = videoDecoder.decode(data, p.offset, p.length);
                    } else {
                        hasParallel = true;
                    }
                }
                if (hasParallel) {
                    decode(data, frame.parts, tplKey, jpegTemplates, tiles, palettes);
                }
                double decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0;
                UI.post(() -> {
                    if (stopped) {
                        for (Bitmap b : tiles) if (b != null) b.recycle();
                        return;
                    }
                    try {
                        listener.onFrame(frame, tiles, palettes, data.length, decodeMs);
                    } catch (RuntimeException | OutOfMemoryError e) {
                        bad(e);
                        return;
                    }
                    ws.send("{\"t\":\"ack\",\"s\":" + frame.sequence + "}");
                });
            } catch (VideoRegionDecoder.VideoException e) {
                Log.w("Peek", "video frame", e);
                end(() -> listener.onBadFrame("video: " + e.getMessage()));
            } catch (RuntimeException | OutOfMemoryError e) {
                bad(e);
            }
        }

        private void bad(Throwable e) {
            Log.w("Peek", "frame", e);
            end(() -> listener.onBadFrame(String.valueOf(e.getMessage())));
        }

        /** This thread and up to three others each take the next non-video tile that is left. */
        private static void decode(
                byte[] data, Frame.Part[] parts, int tplKey, JpegTemplates templates,
                Bitmap[] tiles, byte[][] palettes) {
            AtomicInteger next = new AtomicInteger();
            Runnable work = () -> {
                for (int i; (i = next.getAndIncrement()) < parts.length; ) {
                    Frame.Part p = parts[i];
                    if (p.format == Wire.FMT_VIDEO) continue;
                    if (p.format == Wire.FMT_PALETTE) {
                        palettes[i] = PaletteDecoder.inflate(data, p.offset, p.length);
                    } else if (p.format == Wire.FMT_JPEG_STRIPPED) {
                        byte[] full = templates.splice(tplKey, data, p.offset, p.length);
                        tiles[i] = BitmapFactory.decodeByteArray(full, 0, full.length);
                        if (tiles[i] == null) throw new IllegalArgumentException("Tile format " + p.format);
                    } else {
                        tiles[i] = BitmapFactory.decodeByteArray(data, p.offset, p.length);
                        if (tiles[i] == null) throw new IllegalArgumentException("Tile format " + p.format);
                    }
                }
            };
            List<Future<?>> others = new ArrayList<>();
            for (int i = 1; i < Math.min(parts.length, 4); i++) others.add(DECODE.submit(work));
            work.run();
            try {
                for (Future<?> other : others) other.get();
            } catch (ExecutionException | InterruptedException e) {
                throw new IllegalArgumentException(e.getCause() == null ? e : e.getCause());
            }
        }
    }
}
