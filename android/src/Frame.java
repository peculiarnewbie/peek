package dev.peek.android;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Protocol 4 without optional scroll, stripped JPEG, palette or tile cache extensions. */
final class Frame {
    private static final long MAX_PIXELS = 16_777_216;
    final int width, height;
    final long sequence;
    final Part[] parts;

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
            if (length <= 0 || length > buffer.remaining()
                    || (format != Wire.FMT_JPEG && format != Wire.FMT_WEBP))
                throw new IllegalArgumentException("Bad tile encoding");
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
        in.position(16);
        int flags = in.get() & 255;
        if ((flags & (Wire.FLAG_COPY | Wire.FLAG_CACHE)) != 0 || width == 0 || height == 0
                || width > 8192 || height > 8192 || (long) width * height > MAX_PIXELS || count > 4096)
            throw new IllegalArgumentException("Unsupported frame");
        parts = new Part[count];
        long pixels = 0;
        for (int i = 0; i < count; i++) {
            Part p = parts[i] = new Part(in, (flags & 8) != 0);
            pixels += (long) p.w * p.h;
            if (p.w == 0 || p.h == 0 || p.x + p.w > width || p.y + p.h > height || pixels > MAX_PIXELS * 2)
                throw new IllegalArgumentException("Bad tile bounds");
        }
        if (in.hasRemaining()) throw new IllegalArgumentException("Trailing data");
    }
}
