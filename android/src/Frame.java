package dev.peek.android;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Protocol 4 frame parser including scroll/drag copies, tile cache deltas,
 *  stripped JPEGs, palette batches and hybrid video regions. */
final class Frame {
    private static final long MAX_PIXELS = 25_000_000; // Android draws no bitmap over 100 MB.
    private static final int MAX_CACHE_OPS = 8192;
    private static final int ATLAS_SLOTS = 1024;
    final int width, height, quality, flags;
    final long sequence, hostMicros;
    /** Moves within the picture, done one after another before cache hits and parts are drawn. */
    final Copy[] copies;
    /** Optional tile-cache delta (null when FLAG_CACHE is unset). */
    final Cache cache;
    final Part[] parts;

    static final class Copy {
        final int fromX, fromY, x, y, w, h;
        Copy(ByteBuffer buffer) {
            fromX = u16(buffer);
            fromY = u16(buffer);
            x = u16(buffer);
            y = u16(buffer);
            w = u16(buffer);
            h = u16(buffer);
        }
    }

    static final class CacheOp {
        final int tile, slot;
        final long hash;
        CacheOp(int tile, int slot, long hash) {
            this.tile = tile;
            this.slot = slot;
            this.hash = hash;
        }
    }

    static final class Cache {
        final boolean reset, halfTile, persistent;
        final CacheOp[] hits, puts;
        Cache(ByteBuffer in) {
            int hdr = in.get() & 255;
            if ((hdr & ~7) != 0) throw new IllegalArgumentException("Bad cache header");
            reset = (hdr & 1) != 0;
            halfTile = (hdr & 2) != 0;
            persistent = (hdr & 4) != 0;
            if (persistent && (reset || halfTile))
                throw new IllegalArgumentException("Invalid persistent cache header");
            int hitCount = u16(in);
            if (hitCount > MAX_CACHE_OPS) throw new IllegalArgumentException("Too many cache hits");
            hits = new CacheOp[hitCount];
            for (int i = 0; i < hitCount; i++) {
                int tile = u16(in), slot = u16(in);
                if (!persistent && slot >= ATLAS_SLOTS) throw new IllegalArgumentException("Bad cache slot");
                hits[i] = new CacheOp(tile, slot, 0L);
            }
            int putCount = u16(in);
            if (putCount > MAX_CACHE_OPS) throw new IllegalArgumentException("Too many cache puts");
            puts = new CacheOp[putCount];
            for (int i = 0; i < putCount; i++) {
                int tile = u16(in), slot = u16(in);
                long hash = persistent ? in.getLong() : 0L;
                if (!persistent && slot >= ATLAS_SLOTS) throw new IllegalArgumentException("Bad cache slot");
                puts[i] = new CacheOp(tile, slot, hash);
            }
        }
    }

    static final class Part {
        final int x, y, w, h, offset, length, format;
        Part(ByteBuffer buffer, boolean formats) {
            x = u16(buffer);
            y = u16(buffer);
            w = u16(buffer);
            h = u16(buffer);
            format = formats ? buffer.get() & 255 : Wire.FMT_JPEG;
            length = buffer.getInt();
            offset = buffer.position();
            boolean known = format == Wire.FMT_JPEG || format == Wire.FMT_WEBP
                    || format == Wire.FMT_JPEG_STRIPPED || format == Wire.FMT_PALETTE
                    || format == Wire.FMT_VIDEO;
            if (length <= 0 || length > buffer.remaining() || !known)
                throw new IllegalArgumentException("Bad tile encoding");
            if (format == Wire.FMT_VIDEO && length < 11)
                throw new IllegalArgumentException("Short video header");
            buffer.position(offset + length);
        }
    }

    private static int u16(ByteBuffer in) { return in.getShort() & 0xffff; }

    Frame(byte[] packet) {
        ByteBuffer in = ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN);
        if (in.get() != 1) throw new IllegalArgumentException("Expected screen data");
        sequence = in.getInt() & 0xffffffffL;
        width = u16(in);
        height = u16(in);
        int count = u16(in);
        hostMicros = in.getInt() & 0xffffffffL;
        quality = in.get() & 255;
        flags = in.get() & 255;
        if (width == 0 || height == 0 || width > 8192 || height > 8192
                || (long) width * height > MAX_PIXELS || count > 4096)
            throw new IllegalArgumentException("Unsupported frame");
        copies = new Copy[(flags & Wire.FLAG_COPY) != 0 ? u16(in) : 0];
        for (int i = 0; i < copies.length; i++) {
            Copy c = copies[i] = new Copy(in);
            if (c.fromX + c.w > width || c.fromY + c.h > height || c.x + c.w > width || c.y + c.h > height)
                throw new IllegalArgumentException("Bad copy bounds");
        }
        cache = (flags & Wire.FLAG_CACHE) != 0 ? new Cache(in) : null;
        parts = new Part[count];
        long pixels = 0;
        for (int i = 0; i < count; i++) {
            Part p = parts[i] = new Part(in, (flags & 8) != 0);
            if (p.format != Wire.FMT_PALETTE) pixels += (long) p.w * p.h;
            if (p.w == 0 || p.h == 0 || p.x + p.w > width || p.y + p.h > height || pixels > MAX_PIXELS * 2)
                throw new IllegalArgumentException("Bad tile bounds");
        }
        if (in.hasRemaining()) throw new IllegalArgumentException("Trailing data");
    }
}
