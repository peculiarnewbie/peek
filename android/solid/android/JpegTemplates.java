package dev.peek.app;

import java.util.concurrent.ConcurrentHashMap;

/** Self-priming stripped baseline JPEG reassembly (FMT_JPEG_STRIPPED = 2),
 *  matching client/src/codecs.ts. Pure Java so JVM tests cover it directly. */
final class JpegTemplates {
    static final int HDR_LEN = 623;
    private static final int DIMS_OFF = 25;

    private static final class Template {
        final byte[] head39;
        final byte[] tail584;
        Template(byte[] data, int off) {
            head39 = new byte[39];
            tail584 = new byte[HDR_LEN - 39];
            System.arraycopy(data, off, head39, 0, 39);
            System.arraycopy(data, off + 39, tail584, 0, HDR_LEN - 39);
        }
    }

    private final ConcurrentHashMap<Integer, Template> map = new ConcurrentHashMap<>();

    static int key(int quality, int flags) {
        return (quality << 1) | (flags & 1);
    }

    static boolean isStrippable(byte[] data, int off, int len) {
        if (len < HDR_LEN + 2) return false;
        return (data[off] & 255) == 0xFF && (data[off + 1] & 255) == 0xD8
                && (data[off + 20] & 255) == 0xFF && (data[off + 21] & 255) == 0xC0
                && (data[off + 39] & 255) == 0xFF && (data[off + 40] & 255) == 0xDB
                && (data[off + 609] & 255) == 0xFF && (data[off + 610] & 255) == 0xDA
                && (data[off + 611] & 255) == 0x00 && (data[off + 612] & 255) == 0x0C
                && (data[off + len - 2] & 255) == 0xFF && (data[off + len - 1] & 255) == 0xD9;
    }

    void prime(int key, byte[] data, int off, int len) {
        if (!map.containsKey(key) && isStrippable(data, off, len)) {
            map.putIfAbsent(key, new Template(data, off));
        }
    }

    byte[] splice(int key, byte[] data, int off, int len) {
        Template tpl = map.get(key);
        if (tpl == null || len < 4) throw new IllegalArgumentException("Missing JPEG template " + key);
        int scanLen = len - 4;
        byte[] out = new byte[HDR_LEN + scanLen + 2];
        System.arraycopy(tpl.head39, 0, out, 0, 39);
        System.arraycopy(data, off, out, DIMS_OFF, 4);
        System.arraycopy(tpl.tail584, 0, out, 39, tpl.tail584.length);
        System.arraycopy(data, off + 4, out, HDR_LEN, scanLen);
        out[out.length - 2] = (byte) 0xFF;
        out[out.length - 1] = (byte) 0xD9;
        return out;
    }

    void clear() { map.clear(); }
}
