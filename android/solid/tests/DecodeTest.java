package dev.peek.app;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Map;
import java.util.Random;
import java.util.zip.Deflater;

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
        refused(frame(8, null, new int[][]{{0, 501, 960, 40}}), "a tile outside");

        // FLAG_CACHE delta parsing (reset, hits, puts)
        ByteBuffer cb = ByteBuffer.allocate(128).order(ByteOrder.LITTLE_ENDIAN);
        cb.put((byte) 1).putInt(10).putShort((short) 960).putShort((short) 540).putShort((short) 0)
                .putInt(500).put((byte) 70).put((byte) (8 | Wire.FLAG_CACHE));
        cb.put((byte) 1); // reset=true, halfTile=false, persistent=false
        cb.putShort((short) 1).putShort((short) 3).putShort((short) 42); // 1 hit
        cb.putShort((short) 1).putShort((short) 5).putShort((short) 43); // 1 put
        byte[] cbytes = new byte[cb.position()];
        cb.flip().get(cbytes);
        Frame cf = new Frame(cbytes);
        ok(cf.cache != null && cf.cache.reset && !cf.cache.halfTile && !cf.cache.persistent, "cache header");
        ok(cf.cache.hits.length == 1 && cf.cache.hits[0].tile == 3 && cf.cache.hits[0].slot == 42, "cache hit");
        ok(cf.cache.puts.length == 1 && cf.cache.puts[0].tile == 5 && cf.cache.puts[0].slot == 43, "cache put");
        // Invalid cache slot >= 1024 rejected
        ByteBuffer badSlot = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        badSlot.put((byte) 1).putInt(11).putShort((short) 960).putShort((short) 540).putShort((short) 0)
                .putInt(500).put((byte) 70).put((byte) Wire.FLAG_CACHE)
                .put((byte) 0).putShort((short) 1).putShort((short) 0).putShort((short) 1024).putShort((short) 0);
        byte[] bs = new byte[badSlot.position()];
        badSlot.flip().get(bs);
        refused(bs, "cache slot out of range");

        // FMT_VIDEO parsing and short-header rejection
        ByteBuffer vb = ByteBuffer.allocate(128).order(ByteOrder.LITTLE_ENDIAN);
        vb.put((byte) 1).putInt(12).putShort((short) 960).putShort((short) 540).putShort((short) 1)
                .putInt(500).put((byte) 70).put((byte) 8);
        vb.putShort((short) 0).putShort((short) 0).putShort((short) 320).putShort((short) 240)
                .put((byte) Wire.FMT_VIDEO).putInt(15)
                .put((byte) 3).putShort((short) 1).putShort((short) 320).putShort((short) 240).putInt(0)
                .put(new byte[]{0, 0, 0, 1});
        byte[] vbytes = new byte[vb.position()];
        vb.flip().get(vbytes);
        Frame vf = new Frame(vbytes);
        ok(vf.parts.length == 1 && vf.parts[0].format == Wire.FMT_VIDEO && vf.parts[0].length == 15, "video part");
        ByteBuffer shortVid = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        shortVid.put((byte) 1).putInt(13).putShort((short) 960).putShort((short) 540).putShort((short) 1)
                .putInt(500).put((byte) 70).put((byte) 8)
                .putShort((short) 0).putShort((short) 0).putShort((short) 320).putShort((short) 240)
                .put((byte) Wire.FMT_VIDEO).putInt(4).put(new byte[]{1, 2, 3, 4});
        byte[] sv = new byte[shortVid.position()];
        shortVid.flip().get(sv);
        refused(sv, "short video header");
    }

    static void codecs() {
        // Stripped JPEG template priming & splicing
        byte[] full = new byte[JpegTemplates.HDR_LEN + 6];
        full[0] = (byte) 0xFF; full[1] = (byte) 0xD8;
        full[20] = (byte) 0xFF; full[21] = (byte) 0xC0;
        full[39] = (byte) 0xFF; full[40] = (byte) 0xDB;
        full[609] = (byte) 0xFF; full[610] = (byte) 0xDA;
        full[611] = 0x00; full[612] = 0x0C;
        full[full.length - 2] = (byte) 0xFF; full[full.length - 1] = (byte) 0xD9;
        JpegTemplates tpl = new JpegTemplates();
        int key = JpegTemplates.key(70, 1);
        tpl.prime(key, full, 0, full.length);
        byte[] stripped = new byte[]{0x00, 0x40, 0x00, (byte) 0x80, 0x11, 0x22, 0x33};
        byte[] spliced = tpl.splice(key, stripped, 0, stripped.length);
        ok(spliced.length == JpegTemplates.HDR_LEN + 3 + 2, "spliced jpeg length");
        ok((spliced[25] & 255) == 0 && (spliced[26] & 255) == 0x40 && (spliced[28] & 255) == 0x80, "spliced dims");
        ok(spliced[JpegTemplates.HDR_LEN] == 0x11 && spliced[JpegTemplates.HDR_LEN + 2] == 0x33, "spliced scan");
        ok((spliced[spliced.length - 2] & 255) == 0xFF && (spliced[spliced.length - 1] & 255) == 0xD9, "spliced EOI");

        // Raw-deflate palette batch: one 4x2 solid tile + one 2x2 2-color tile
        ByteArrayOutputStream raw = new ByteArrayOutputStream();
        // Solid tile at (8, 16), 4x2, n=1, RGB=(0x12, 0x34, 0x56)
        raw.write(8); raw.write(0); raw.write(16); raw.write(0); raw.write(4); raw.write(2); raw.write(1);
        raw.write(0x12); raw.write(0x34); raw.write(0x56);
        // 2-color tile at (0, 0), 2x2, n=2, color0=(255,0,0), color1=(0,0,255), bits=0b1010 -> [c0, c1, c0, c1]
        raw.write(0); raw.write(0); raw.write(0); raw.write(0); raw.write(2); raw.write(2); raw.write(2);
        raw.write(255); raw.write(0); raw.write(0);
        raw.write(0); raw.write(0); raw.write(255);
        raw.write(0b1010);
        byte[] plain = raw.toByteArray();
        Deflater def = new Deflater(Deflater.DEFAULT_COMPRESSION, true);
        def.setInput(plain);
        def.finish();
        byte[] compressed = new byte[256];
        int clen = def.deflate(compressed);
        def.end();
        byte[] inflated = PaletteDecoder.inflate(compressed, 0, clen);
        int[] solidHit = new int[5];
        int[] tileHit = new int[4];
        PaletteDecoder.decode(inflated, 64, 64, new int[64 * 64], new int[128], new PaletteDecoder.TileSink() {
            @Override public void fillSolid(int x, int y, int w, int h, int argb) {
                solidHit[0] = x; solidHit[1] = y; solidHit[2] = w; solidHit[3] = h; solidHit[4] = argb;
            }
            @Override public void drawTile(int x, int y, int w, int h, int[] argb) {
                System.arraycopy(argb, 0, tileHit, 0, 4);
            }
        });
        ok(solidHit[0] == 8 && solidHit[1] == 16 && solidHit[4] == 0xFF123456, "palette solid ARGB");
        ok(tileHit[0] == 0xFFFF0000 && tileHit[1] == 0xFF0000FF && tileHit[2] == 0xFFFF0000 && tileHit[3] == 0xFF0000FF,
                "palette 1-bit ARGB order");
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
        codecs();
        codes();
        System.out.println("PASS " + checks);
    }
}
