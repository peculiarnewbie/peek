package dev.peek.app;

import android.graphics.Bitmap;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Build;
import android.util.Log;
import java.io.IOException;
import java.nio.ByteBuffer;

/** Stateful hardware-backed MediaCodec decoder for FMT_VIDEO (4) hot-region streams:
 *  codec 0 = VP8, codec 1 = H.264 Constrained Baseline Annex B. */
final class VideoRegionDecoder {
    static final int HEADER_LEN = 11;
    static final int CODEC_VP8 = 0;
    static final int CODEC_H264 = 1;

    static final class VideoException extends RuntimeException {
        VideoException(String msg, Throwable cause) { super(msg, cause); }
        VideoException(String msg) { super(msg); }
    }

    private MediaCodec codec;
    private int activeCodec = -1;
    private int activeStreamId = -1;
    private int activeW = 0;
    private int activeH = 0;
    private boolean needKey = true;
    private int[] argbBuf;

    /** Decode one FMT_VIDEO payload. Returns null if awaiting a keyframe; throws VideoException on failure. */
    Bitmap decode(byte[] data, int off, int len) {
        if (len < HEADER_LEN) throw new VideoException("short video packet");
        int flags = data[off] & 255;
        boolean isKey = (flags & 1) != 0;
        int kind = (flags >>> 1) & 7;
        if (kind != CODEC_VP8 && kind != CODEC_H264) throw new VideoException("unknown video codec " + kind);
        int streamId = (data[off + 1] & 255) | ((data[off + 2] & 255) << 8);
        int codedW = (data[off + 3] & 255) | ((data[off + 4] & 255) << 8);
        int codedH = (data[off + 5] & 255) | ((data[off + 6] & 255) << 8);
        long tsUs = (data[off + 7] & 255L)
                | ((data[off + 8] & 255L) << 8)
                | ((data[off + 9] & 255L) << 16)
                | ((data[off + 10] & 255L) << 24);
        int bsOff = off + HEADER_LEN;
        int bsLen = len - HEADER_LEN;
        if (codedW < 16 || codedH < 16 || codedW > 4096 || codedH > 4096 || bsLen <= 0)
            throw new VideoException("invalid video dimensions");

        if (codec == null || activeCodec != kind || activeStreamId != streamId
                || activeW != codedW || activeH != codedH) {
            reconfigure(kind, streamId, codedW, codedH);
        }
        if (needKey && !isKey) return null;

        try {
            int inIdx = codec.dequeueInputBuffer(50_000);
            if (inIdx < 0) throw new VideoException("video input stalled");
            ByteBuffer inBuf = codec.getInputBuffer(inIdx);
            if (inBuf == null || inBuf.capacity() < bsLen) throw new VideoException("video input buffer too small");
            inBuf.clear();
            inBuf.put(data, bsOff, bsLen);
            int qFlags = isKey ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
            codec.queueInputBuffer(inIdx, 0, bsLen, tsUs, qFlags);

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            int attempts = isKey ? 12 : 6;
            for (int i = 0; i < attempts; i++) {
                int outIdx = codec.dequeueOutputBuffer(info, 25_000);
                if (outIdx >= 0) {
                    Bitmap bmp = null;
                    try {
                        Image img = codec.getOutputImage(outIdx);
                        if (img != null) {
                            try {
                                bmp = yuvToBitmap(img, codedW, codedH);
                            } finally {
                                img.close();
                            }
                        }
                    } finally {
                        codec.releaseOutputBuffer(outIdx, false);
                    }
                    if (bmp == null) throw new VideoException("empty video output image");
                    needKey = false;
                    return bmp;
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    // Format negotiated; immediately poll for the decoded frame.
                }
            }
            // Some decoders buffer the very first frame until the next input; avoid erroring on keyframe warmup.
            if (isKey) {
                needKey = false;
                return null;
            }
            throw new VideoException("video decode timed out");
        } catch (VideoException e) {
            close();
            throw e;
        } catch (RuntimeException e) {
            close();
            throw new VideoException("video decode failed: " + e.getMessage(), e);
        }
    }

    private void reconfigure(int kind, int streamId, int w, int h) {
        close();
        String mime = kind == CODEC_H264 ? MediaFormat.MIMETYPE_VIDEO_AVC : MediaFormat.MIMETYPE_VIDEO_VP8;
        try {
            MediaCodec mc = MediaCodec.createDecoderByType(mime);
            MediaFormat fmt = MediaFormat.createVideoFormat(mime, w, h);
            fmt.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
            fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, Math.max(w * h, 262_144));
            if (Build.VERSION.SDK_INT >= 30) {
                fmt.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
            }
            mc.configure(fmt, null, null, 0);
            mc.start();
            this.codec = mc;
            this.activeCodec = kind;
            this.activeStreamId = streamId;
            this.activeW = w;
            this.activeH = h;
            this.needKey = true;
        } catch (IOException | RuntimeException e) {
            close();
            throw new VideoException("cannot open " + mime + " decoder: " + e.getMessage(), e);
        }
    }

    private Bitmap yuvToBitmap(Image img, int targetW, int targetH) {
        int w = Math.min(targetW, img.getWidth());
        int h = Math.min(targetH, img.getHeight());
        Image.Plane[] planes = img.getPlanes();
        if (planes.length < 3) return null;
        ByteBuffer yBuf = planes[0].getBuffer();
        ByteBuffer uBuf = planes[1].getBuffer();
        ByteBuffer vBuf = planes[2].getBuffer();
        int yRowStride = planes[0].getRowStride();
        int yPixStride = planes[0].getPixelStride();
        int uRowStride = planes[1].getRowStride();
        int uPixStride = planes[1].getPixelStride();
        int vRowStride = planes[2].getRowStride();
        int vPixStride = planes[2].getPixelStride();

        int pixels = w * h;
        if (argbBuf == null || argbBuf.length < pixels) argbBuf = new int[pixels];
        int[] out = argbBuf;

        // Fast path when Y is tightly packed (pixelStride == 1), which is true on virtually all Android devices.
        for (int y = 0; y < h; y++) {
            int yRow = y * yRowStride;
            int uvY = y >>> 1;
            int uRow = uvY * uRowStride;
            int vRow = uvY * vRowStride;
            int dstRow = y * w;
            for (int x = 0; x < w; x++) {
                int yVal = (yBuf.get(yRow + x * yPixStride) & 255) - 16;
                if (yVal < 0) yVal = 0;
                int uvX = x >>> 1;
                int uVal = (uBuf.get(uRow + uvX * uPixStride) & 255) - 128;
                int vVal = (vBuf.get(vRow + uvX * vPixStride) & 255) - 128;
                int c = 298 * yVal + 128;
                int r = (c + 409 * vVal) >> 8;
                int g = (c - 100 * uVal - 208 * vVal) >> 8;
                int b = (c + 516 * uVal) >> 8;
                if (r < 0) r = 0; else if (r > 255) r = 255;
                if (g < 0) g = 0; else if (g > 255) g = 255;
                if (b < 0) b = 0; else if (b > 255) b = 255;
                out[dstRow + x] = 0xFF000000 | (r << 16) | (g << 8) | b;
            }
        }
        return Bitmap.createBitmap(out, w, h, Bitmap.Config.ARGB_8888);
    }

    void close() {
        MediaCodec mc = codec;
        codec = null;
        activeCodec = -1;
        activeStreamId = -1;
        activeW = 0;
        activeH = 0;
        needKey = true;
        if (mc != null) {
            try { mc.stop(); } catch (RuntimeException ignored) {}
            try { mc.release(); } catch (RuntimeException e) { Log.w("Peek", "video release: " + e); }
        }
    }
}
