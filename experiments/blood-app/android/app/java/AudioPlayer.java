package dev.peek.blood;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaFormat;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.ArrayBlockingQueue;

/** Low-latency Opus audio decoder and AudioTrack player (48 kHz stereo, 20 ms frames). */
final class AudioPlayer {
    private static final int RATE = 48000;
    private static final int CHANNELS = 2;
    private static final int MAX_QUEUE = 10;

    private final ArrayBlockingQueue<byte[]> queue = new ArrayBlockingQueue<>(MAX_QUEUE);
    private volatile boolean running;
    private volatile float gain = 1f;
    private Thread worker;

    /** Out of 100. Squared as in web/desktop.js, so half way sounds about half as loud. */
    void setVolume(int percent) {
        float v = Math.max(0, Math.min(100, percent)) / 100f;
        gain = v * v;
    }

    synchronized void setEnabled(boolean on) {
        if (on == running) return;
        if (!on) {
            running = false;
            queue.clear();
            if (worker != null) {
                worker.interrupt();
                try { worker.join(500); } catch (InterruptedException ignored) {}
                worker = null;
            }
            return;
        }
        queue.clear();
        running = true;
        worker = new Thread(this::run, "PeekAudio");
        worker.start();
    }

    /** Enqueue a raw binary WebSocket packet `[3][seq u32][pts_ms u32][opus...]`. */
    void play(byte[] packet) {
        if (!running || packet == null || packet.length <= 9) return;
        if (!queue.offer(packet)) {
            queue.poll(); // drop oldest to keep latency bounded
            queue.offer(packet);
        }
    }

    private static ByteBuffer opusHead() {
        ByteBuffer b = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN);
        b.put(new byte[]{'O', 'p', 'u', 's', 'H', 'e', 'a', 'd'});
        b.put((byte) 1);           // version
        b.put((byte) CHANNELS);    // channel count
        b.putShort((short) 312);   // pre-skip (6.5 ms at 48 kHz)
        b.putInt(RATE);            // input sample rate
        b.putShort((short) 0);     // output gain
        b.put((byte) 0);           // channel mapping family
        b.flip();
        return b;
    }

    private static ByteBuffer leLong(long value) {
        ByteBuffer b = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        b.putLong(value);
        b.flip();
        return b;
    }

    private void run() {
        MediaCodec codec = null;
        AudioTrack track = null;
        try {
            MediaFormat fmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, RATE, CHANNELS);
            fmt.setByteBuffer("csd-0", opusHead());
            fmt.setByteBuffer("csd-1", leLong(6_500_000L));
            fmt.setByteBuffer("csd-2", leLong(80_000_000L));

            codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS);
            codec.configure(fmt, null, null, 0);
            codec.start();

            int minBuf = AudioTrack.getMinBufferSize(RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT);
            int bufBytes = Math.max(minBuf, 960 * CHANNELS * 2 * 3); // ~60 ms
            track = new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_UNKNOWN)
                    .build())
                .setAudioFormat(new AudioFormat.Builder()
                    .setSampleRate(RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build())
                .setBufferSizeInBytes(bufBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build();
            float applied = gain;
            track.setVolume(applied);
            track.play();

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            byte[] pcm = new byte[960 * CHANNELS * 2 * 2];

            while (running) {
                byte[] pkt = queue.take();
                if (!running) break;
                int payloadLen = pkt.length - 9;
                if (payloadLen <= 0) continue;
                long ptsUs = (ByteBuffer.wrap(pkt, 5, 4).order(ByteOrder.LITTLE_ENDIAN).getInt() & 0xffffffffL) * 1000L;

                int inIx = codec.dequeueInputBuffer(10_000);
                if (inIx >= 0) {
                    ByteBuffer inBuf = codec.getInputBuffer(inIx);
                    if (inBuf != null && inBuf.capacity() >= payloadLen) {
                        inBuf.clear();
                        inBuf.put(pkt, 9, payloadLen);
                        codec.queueInputBuffer(inIx, 0, payloadLen, ptsUs, 0);
                    } else {
                        codec.queueInputBuffer(inIx, 0, 0, 0, 0);
                    }
                }

                while (running) {
                    int outIx = codec.dequeueOutputBuffer(info, 2_000);
                    if (outIx < 0) break;
                    ByteBuffer outBuf = codec.getOutputBuffer(outIx);
                    if (outBuf != null && info.size > 0) {
                        if (pcm.length < info.size) pcm = new byte[info.size];
                        outBuf.position(info.offset);
                        outBuf.get(pcm, 0, info.size);
                        // Only this thread touches the track. AudioTrack smooths the step.
                        if (applied != gain) track.setVolume(applied = gain);
                        track.write(pcm, 0, info.size);
                    }
                    codec.releaseOutputBuffer(outIx, false);
                }
            }
        } catch (InterruptedException ignored) {
        } catch (Throwable ignored) {
        } finally {
            running = false;
            if (track != null) {
                try { track.stop(); } catch (Throwable ignored) {}
                try { track.release(); } catch (Throwable ignored) {}
            }
            if (codec != null) {
                try { codec.stop(); } catch (Throwable ignored) {}
                try { codec.release(); } catch (Throwable ignored) {}
            }
        }
    }
}
