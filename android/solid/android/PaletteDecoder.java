package dev.peek.app;

import java.io.ByteArrayOutputStream;
import java.util.zip.DataFormatException;
import java.util.zip.Inflater;

/** Raw DEFLATE palette batch inflation & unpacking (FMT_PALETTE = 3),
 *  matching client/src/codecs.ts. Pure Java so JVM tests cover it directly. */
final class PaletteDecoder {
    private static final int MAX_INFLATED = 16 << 20;

    interface TileSink {
        void fillSolid(int x, int y, int w, int h, int argb);
        void drawTile(int x, int y, int w, int h, int[] argb);
    }

    /** Inflate raw DEFLATE bytes (nowrap = true) with an upper bound against bombs. */
    static byte[] inflate(byte[] data, int off, int len) {
        Inflater inf = new Inflater(true);
        try {
            inf.setInput(data, off, len);
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(Math.max(len * 4, 4096), 1 << 20));
            byte[] buf = new byte[16384];
            int total = 0;
            while (!inf.finished()) {
                int n = inf.inflate(buf);
                if (n > 0) {
                    total += n;
                    if (total > MAX_INFLATED) throw new IllegalArgumentException("Palette batch too large");
                    out.write(buf, 0, n);
                } else if (inf.needsInput() || inf.needsDictionary()) {
                    throw new IllegalArgumentException("Truncated palette deflate stream");
                }
            }
            return out.toByteArray();
        } catch (DataFormatException e) {
            throw new IllegalArgumentException("Bad palette deflate data", e);
        } finally {
            inf.end();
        }
    }

    /** Unpack every tile in an inflated palette batch into `sink`, using ARGB_8888 pixels. */
    static void decode(byte[] raw, int frameW, int frameH, int[] tileArgb, int[] palArgb, TileSink sink) {
        int p = 0;
        int end = raw.length;
        while (p + 7 <= end) {
            int cx = (raw[p] & 255) | ((raw[p + 1] & 255) << 8);
            int cy = (raw[p + 2] & 255) | ((raw[p + 3] & 255) << 8);
            int bw = raw[p + 4] & 255;
            int bh = raw[p + 5] & 255;
            int n = raw[p + 6] & 255;
            p += 7;
            if (n == 0 || n > 128 || bw == 0 || bw > 64 || bh == 0 || bh > 64
                    || cx + bw > frameW || cy + bh > frameH || p + n * 3 > end) {
                throw new IllegalArgumentException("Invalid palette tile");
            }
            if (n == 1) {
                int argb = 0xFF000000 | ((raw[p] & 255) << 16) | ((raw[p + 1] & 255) << 8) | (raw[p + 2] & 255);
                p += 3;
                sink.fillSolid(cx, cy, bw, bh, argb);
                continue;
            }
            for (int i = 0; i < n; i++, p += 3) {
                palArgb[i] = 0xFF000000 | ((raw[p] & 255) << 16) | ((raw[p + 1] & 255) << 8) | (raw[p + 2] & 255);
            }
            int count = bw * bh;
            int needed = n <= 2 ? (count + 7) >>> 3 : n <= 4 ? (count + 3) >>> 2 : n <= 16 ? (count + 1) >>> 1 : count;
            if (p + needed > end) throw new IllegalArgumentException("Incomplete palette indices");
            if (n <= 2) {
                for (int i = 0; i < count; ) {
                    int b = raw[p++] & 255;
                    int lim = Math.min(8, count - i);
                    for (int j = 0; j < lim; j++) tileArgb[i++] = palArgb[(b >>> j) & 1];
                }
            } else if (n <= 4) {
                for (int i = 0; i < count; ) {
                    int b = raw[p++] & 255;
                    int lim = Math.min(4, count - i);
                    for (int j = 0; j < lim; j++) tileArgb[i++] = palArgb[(b >>> (j * 2)) & 3];
                }
            } else if (n <= 16) {
                for (int i = 0; i < count; ) {
                    int b = raw[p++] & 255;
                    tileArgb[i++] = palArgb[b & 0x0F];
                    if (i < count) tileArgb[i++] = palArgb[b >>> 4];
                }
            } else {
                for (int i = 0; i < count; i++) tileArgb[i] = palArgb[raw[p++] & 255];
            }
            sink.drawTile(cx, cy, bw, bh, tileArgb);
        }
        if (end == 0 || p != end) throw new IllegalArgumentException("Incomplete palette batch");
    }
}
