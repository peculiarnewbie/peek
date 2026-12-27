package dev.peek.app;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Map;
import java.util.Random;

/** Frame.java and QrDecoder.java on the JVM. Run by tests/updates.py. */
final class DecodeTest {
    static int checks;
    static void ok(boolean value, String what) {
        if (!value) throw new AssertionError(what);
        checks++;
    }

    static byte[] frame(int flags, int[][] copies, int[][] parts) {
        ByteBuffer out = ByteBuffer.allocate(4096).order(ByteOrder.LITTLE_ENDIAN);
        out.put((byte) 1).putInt(9).putShort((short) 960).putShort((short) 540).putShort((short) parts.length)
                .putInt(2500).put((byte) 70).put((byte) flags);
        if ((flags & 16) != 0) {
            out.putShort((short) copies.length);
            for (int[] c : copies) for (int v : c) out.putShort((short) v);
        }
        for (int[] p : parts) {
            for (int v : p) out.putShort((short) v);
            if ((flags & 8) != 0) out.put((byte) Wire.FMT_WEBP);
            out.putInt(3).put(new byte[]{5, 6, 7});
        }
        byte[] bytes = new byte[out.position()];
        out.flip().get(bytes);
        return bytes;
    }

    static void names() {
        ok(FileName.of("attachment; filename=\"r.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20a+b.pdf").equals("r\u00e9sum\u00e9 a+b.pdf"), "encoded name");
        ok(FileName.of("attachment; filename=\"a b.txt\"").equals("a b.txt"), "plain name");
        ok(FileName.of("attachment; filename=\"../../x\"; filename*=UTF-8''..%2F..%2Fx").equals(".._.._x"), "no folders");
        ok(FileName.of(null).equals("download") && FileName.of("attachment; filename=\"..\"").equals("download"), "no name");
    }

    static void refused(byte[] bytes, String what) {
        try { new Frame(bytes); } catch (RuntimeException expected) { checks++; return; }
        throw new AssertionError(what);
    }

    static void frames() {
        Frame f = new Frame(frame(8 | 2, null, new int[][]{{64, 32, 128, 64}}));
        ok(f.copies.length == 0 && f.parts.length == 1 && f.parts[0].x == 64 && f.parts[0].length == 3, "tiles");
        ok(f.sequence == 9 && f.hostMicros == 2500 && f.quality == 70 && f.flags == 10, "header");
        // A window scrolled: the host moves what is there, then draws the new lines.
        f = new Frame(frame(8 | 16, new int[][]{{0, 40, 0, 0, 960, 500}, {10, 0, 0, 0, 20, 20}}, new int[][]{{0, 500, 960, 40}}));
        ok(f.copies.length == 2 && f.copies[0].fromY == 40 && f.copies[0].y == 0 && f.copies[0].h == 500, "copies");
        ok(f.parts.length == 1 && f.parts[0].y == 500, "tiles after copies");
        ok(new Frame(frame(16, new int[][]{{0, 40, 0, 0, 960, 500}}, new int[][]{})).copies.length == 1, "only a copy");
        refused(frame(16, new int[][]{{0, 41, 0, 0, 960, 500}}, new int[][]{}), "a copy from outside");
        refused(frame(16, new int[][]{{0, 0, 1, 0, 960, 500}}, new int[][]{}), "a copy to outside");
        refused(frame(32, null, new int[][]{}), "cached tiles were not asked for");
        refused(frame(8, null, new int[][]{{0, 501, 960, 40}}), "a tile outside");
    }

    /** What a camera sees: the code turned, small in the picture, uneven light, noise, padded rows. */
    static ByteBuffer picture(String text, double degrees, int side, boolean lightOnDark, int stride) throws Exception {
        BitMatrix code = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, Map.of(EncodeHintType.MARGIN, 4));
        ByteBuffer out = ByteBuffer.allocateDirect(stride * 719 + 1280);
        Random noise = new Random(1);
        double turn = Math.toRadians(degrees), scale = code.getWidth() / (double) side;
        for (int y = 0; y < 720; y++) for (int x = 0; x < 1280; x++) {
            double dx = x - 700, dy = y - 330;
            int u = (int) Math.floor((dx * Math.cos(turn) + dy * Math.sin(turn)) * scale + code.getWidth() / 2.0);
            int v = (int) Math.floor((dy * Math.cos(turn) - dx * Math.sin(turn)) * scale + code.getHeight() / 2.0);
            boolean in = u >= 0 && v >= 0 && u < code.getWidth() && v < code.getHeight();
            int light = !in ? 90 : code.get(u, v) != lightOnDark ? 45 : 190;
            out.put(y * stride + x, (byte) Math.max(0, Math.min(255, light + x / 40 + noise.nextInt(25) - 12)));
        }
        return out;
    }

    static void codes() throws Exception {
        String link = "https://peek.peculiarnewbie.com/pair?host=desktop-work.tail1234.ts.net&name=Desktop#code=ABCD-EFGH-2345";
        QrDecoder decoder = new QrDecoder();
        for (int stride : new int[]{1280, 1344}) for (int degrees : new int[]{0, 12, 90, 180, 270})
            for (boolean lightOnDark : new boolean[]{false, true}) {
                String found = null;
                for (int i = 0; i < 2 && found == null; i++)
                    found = decoder.read(picture(link, degrees, 330, lightOnDark, stride), stride, 1280, 720);
                ok(link.equals(found), "code at " + degrees + " degrees, light on dark " + lightOnDark + ", stride " + stride);
            }
        ok(decoder.read(ByteBuffer.allocateDirect(1280 * 720), 1280, 1280, 720) == null, "no code");
        ok(decoder.read(ByteBuffer.allocateDirect(100), 1280, 1280, 720) == null, "a short picture");
    }

    public static void main(String[] args) throws Exception {
        names();
        frames();
        codes();
        System.out.println("PASS " + checks);
    }
}
